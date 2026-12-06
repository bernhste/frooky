import type { TargetStructDescriptor } from "frida-swift-bridge/dist/abi/metadata.js";
import { ContextDescriptorKind } from "frida-swift-bridge/dist/abi/metadatavalues.js";
// before frida-swift-bridge's lib/types.js, which runs lib/macho.js at import time
import { appCaller, appTypesLoaded, bytesAt, findFunctions, mangledIdentifier, moduleOfType, pointerNames, typeDescriptor } from "./probeSupport";
import { Struct } from "frida-swift-bridge/dist/lib/types.js";
import { CATALOG, CatalogReport, catalogProbe } from "./swiftAbiCatalog";

// The Swift ABI probe, a Frida script in the iOS target app: in which registers and memory the compiler passes Swift
// values, see docs/swift-abi.md. runSwiftAbiProbe.ts loads it and calls `run()` through RPC. It has two parts:
// - the type catalog (swiftAbiCatalog.ts): where each kind of value is, as argument and as return value, in other
//   orders and beyond the argument registers
// - the special cases below: `self`, nested types and Apple's APIs. Each hooks functions with a plain Interceptor,
//   calls a `call...` function of the app's MastgSwiftApis that calls them, and reports the functions it found (in the
//   symbol table or the exports), whether each was entered, its registers on entry and leave, and the bytes at the
//   address x8 held on entry.

// how long a special case calls the app's function until every hooked function was entered and left: some of the
// functions it hooks aren't called by the app's function, e.g. the other overloads of `URL.init(string:...)`
const PROBE_MS = 3000;

// the registers a function returns its result in, if it doesn't return it through the address in x8
const RETURN_X_REGISTERS = ["x0", "x1", "x2", "x3"];
const RETURN_D_REGISTERS = ["d0", "d1"];
// how many bytes of an indirect result a special case logs, from the address x8 held on entry
const INDIRECT_RESULT_BYTES = 16;

const X_REGISTERS = ["x0", "x1", "x2", "x3", "x4", "x5", "x6", "x7", "x8", "x20", "x21"];
const D_REGISTERS = ["d0", "d1", "d2", "d3"];

// the special cases' functions are in this type of the app
const APP_TYPE = "MASTestApp.MastgSwiftApis";

function registersOf(context: CpuContext, xRegisters: string[], dRegisters: string[]): Record<string, string | number> {
  const registers = context as unknown as Record<string, NativePointer | number>;
  return Object.fromEntries([...xRegisters.map((name) => [name, registers[name].toString()]), ...dRegisters.map((name) => [name, registers[name]])]);
}

type Leave = { registersOnLeave: Record<string, string | number>; bytesAtX8OfEntry: string };

// A function to look for: in the module that defines `type`, or `module` if given, those whose demangled name starts
// with `prefix`. `module` is for a type whose descriptor the probe doesn't find by its name, e.g. the generic HMAC.
type ProbeTarget = { type: string; prefix: string; module?: string };

// What a probe measures: the functions of `targets`, called by the app's `caller`, which returns `expected`
type Probe = { label: string; description: string; caller: string; targets: ProbeTarget[]; expected: number };

type ProbeReport = {
  label: string;
  description: string;
  caller: string;
  expected: number;
  // whether the app's function returned `expected`
  ok: boolean;
  result?: number;
  error?: string;
  functions?: Record<string, unknown>[];
};

// Hooks the functions of the probe's targets, calls its app function until each was entered and left on this thread or
// PROBE_MS passed, and reports what it found. On leave, it reads the result registers and the bytes at the address x8
// held on entry, where a function writes a result it returns indirectly.
async function probe({ label, description, caller: callerName, targets, expected }: Probe): Promise<ProbeReport> {
  const caller = appCaller(APP_TYPE, callerName);
  const functions = targets.flatMap(({ type, prefix, module }) =>
    findFunctions(module ? Process.getModuleByName(module) : moduleOfType(type), mangledIdentifier(type), prefix),
  );
  const pointersOnEntry = new Map<string, Record<string, string>>();
  const entries = new Map<string, Record<string, string | number>>();
  const leaves = new Map<string, Leave>();
  const threadId = Process.getCurrentThreadId();
  const listeners = functions.map((fn) =>
    Interceptor.attach(fn.address, {
      onEnter() {
        if (this.threadId !== threadId || entries.has(fn.mangled)) return;
        entries.set(fn.mangled, registersOf(this.context, X_REGISTERS, D_REGISTERS));
        const registers = this.context as unknown as Record<string, NativePointer>;
        pointersOnEntry.set(fn.mangled, pointerNames(Object.fromEntries(X_REGISTERS.map((name) => [name, registers[name]]))));
        this.x8OfEntry = (this.context as Arm64CpuContext).x8;
      },
      onLeave() {
        if (this.threadId !== threadId || !this.x8OfEntry || leaves.has(fn.mangled)) return;
        leaves.set(fn.mangled, {
          registersOnLeave: registersOf(this.context, RETURN_X_REGISTERS, RETURN_D_REGISTERS),
          bytesAtX8OfEntry: bytesAt(this.x8OfEntry as NativePointer, INDIRECT_RESULT_BYTES),
        });
      },
    }),
  );
  Interceptor.flush();
  let result: number;
  try {
    const deadline = Date.now() + PROBE_MS;
    do {
      result = caller();
      if (leaves.size === functions.length) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    } while (Date.now() < deadline);
  } finally {
    listeners.forEach((listener) => listener.detach());
    Interceptor.flush();
  }
  return {
    label,
    description,
    caller: callerName,
    expected,
    ok: result === expected,
    result,
    functions: functions.map(({ module, source, mangled, demangled }) => ({
      module,
      source,
      mangled,
      demangled,
      registersOnEntry: entries.get(mangled) ?? "not entered",
      pointersOnEntry: pointersOnEntry.get(mangled),
      ...leaves.get(mangled),
    })),
  };
}

// The layout of a struct from its value witness table, and the module that defines it
function structLayout(qualifiedName: string): Record<string, unknown> {
  const descriptor = typeDescriptor(qualifiedName);
  if (!descriptor) return { type: qualifiedName, found: false };
  const module = Process.findModuleByAddress(descriptor.handle)?.name;
  try {
    if (descriptor.getKind() !== ContextDescriptorKind.Struct) return { type: qualifiedName, kind: descriptor.getKind() };
    const metadata = new Struct(descriptor as TargetStructDescriptor, {}).$metadata;
    const { size, stride } = metadata.getTypeLayout();
    const { flags } = metadata.getValueWitnesses();
    return {
      type: qualifiedName,
      module,
      size,
      stride,
      pod: flags.isPOD,
      bitwiseTakable: flags.isBitwiseTakable,
      inline: flags.isInlineStorage,
    };
  } catch (e) {
    return { type: qualifiedName, module, error: String(e) };
  }
}

// Mach-O load commands, see <mach-o/loader.h>
const LC_ID_DYLIB = 0xd;
const LC_BUILD_VERSION = 0x32;
const MH_MAGIC_64 = 0xfeedfacf;
// the platforms of LC_BUILD_VERSION
const PLATFORMS: Record<number, string> = { 1: "macOS", 2: "iOS", 6: "Mac Catalyst", 7: "iOS Simulator" };
// besides the app's own modules, those whose versions and architectures the report lists
const SYSTEM_MODULES = ["libswiftCore.dylib", "Foundation", "CryptoKit"];
// the environment variables of a simulator's app that tell which simulator it runs in
const SIMULATOR_VARIABLES = ["SIMULATOR_DEVICE_NAME", "SIMULATOR_MODEL_IDENTIFIER", "SIMULATOR_RUNTIME_VERSION", "SIMULATOR_RUNTIME_BUILD_VERSION"];

// A version of a load command, e.g. 0x001a0300 is 26.3.0
function machOVersion(version: number): string {
  return `${version >>> 16}.${(version >>> 8) & 0xff}.${version & 0xff}`;
}

// What a module's Mach-O header says: its architecture, the platform and SDK it was built for, and a library's version.
// Names only, no paths: in the simulator, paths contain the user's home.
function machOInfo(module: Module): Record<string, unknown> {
  const header = module.base;
  if (header.readU32() !== MH_MAGIC_64) return { module: module.name, error: "not a 64-bit Mach-O" };
  // 2 is arm64e, whose pointers are signed; the bits above are its pointer authentication ABI version
  const cpuSubtype = header.add(8).readU32();
  const info: Record<string, unknown> = { module: module.name, arch: (cpuSubtype & 0xff) === 2 ? "arm64e" : Process.arch, cpuSubtype };
  // after the 32 bytes of mach_header_64
  let command = header.add(32);
  for (let i = header.add(16).readU32(); i > 0; i--) {
    const type = command.readU32();
    if (type === LC_BUILD_VERSION) {
      const platform = command.add(8).readU32();
      Object.assign(info, {
        platform: PLATFORMS[platform] ?? platform,
        minOS: machOVersion(command.add(12).readU32()),
        sdk: machOVersion(command.add(16).readU32()),
      });
    } else if (type === LC_ID_DYLIB) {
      info.version = machOVersion(command.add(16).readU32());
    }
    command = command.add(command.add(4).readU32());
  }
  return info;
}

function sysctlString(name: string): string | undefined {
  const address = Module.findGlobalExportByName("sysctlbyname");
  if (!address) return undefined;
  const sysctlbyname = new NativeFunction(address, "int", ["pointer", "pointer", "pointer", "pointer", "size_t"]);
  const nameString = Memory.allocUtf8String(name);
  const size = Memory.alloc(8);
  if (sysctlbyname(nameString, NULL, size, NULL, 0) !== 0) return undefined;
  const value = Memory.alloc(size.readU64().toNumber());
  if (sysctlbyname(nameString, value, size, NULL, 0) !== 0) return undefined;
  return value.readUtf8String() ?? undefined;
}

// Where the probe ran. In the simulator, `kernel` is the Mac's and `simulator` the simulated device's; on a device,
// `kernel` has the iOS version and the hardware model, e.g. `iPhone15,2`. No device names or identifiers.
function environment(): Record<string, unknown> {
  const getenv = new NativeFunction(Module.getGlobalExportByName("getenv"), "pointer", ["pointer"]);
  const simulator = Object.fromEntries(
    SIMULATOR_VARIABLES.map((name) => [name, getenv(Memory.allocUtf8String(name))] as const)
      .filter(([, value]) => !value.isNull())
      .map(([name, value]) => [name, value.readUtf8String()]),
  );
  const appType = typeDescriptor(APP_TYPE);
  const appModules = [Process.mainModule, ...(appType ? [Process.getModuleByAddress(appType.handle)] : [])].filter(
    (module, i, all) => all.findIndex((other) => other.base.equals(module.base)) === i,
  );
  const systemModules = SYSTEM_MODULES.map((name) => Process.findModuleByName(name)).filter((module): module is Module => module !== null);
  return {
    arch: Process.arch,
    platform: Process.platform,
    frida: Frida.version,
    scriptRuntime: Script.runtime,
    kernel: {
      osProductVersion: sysctlString("kern.osproductversion"),
      osBuild: sysctlString("kern.osversion"),
      machine: sysctlString("hw.machine"),
      model: sysctlString("hw.model"),
    },
    ...(Object.keys(simulator).length > 0 && { simulator }),
    modules: [...appModules, ...systemModules].map(machOInfo),
  };
}

// the structs the probe passes, whose layouts the report lists
const STRUCTS = [
  "MASTestApp.MastgMixed",
  "MASTestApp.MastgFourInts",
  "MASTestApp.MastgFiveInts",
  "Foundation.Date",
  "Foundation.URL",
  "Foundation.Data",
  "CryptoKit.Insecure.MD5",
  "CryptoKit.SymmetricKey",
];

const SPECIAL_CASES: Probe[] = [
  {
    label: "MastgMixed by value",
    description: "a struct of a Double and an Int, as argument and return value",
    caller: "callPassMixed",
    targets: [{ type: APP_TYPE, prefix: `${APP_TYPE}.passMixed(` }],
    expected: 8,
  },
  {
    label: "self of a struct",
    description: "an instance method of a struct, whose struct is self",
    caller: "callScaled",
    targets: [{ type: "MASTestApp.MastgMixed", prefix: "MASTestApp.MastgMixed.scaled(" }],
    expected: 12,
  },
  {
    label: "nested type",
    description: "a static method of a type nested two levels deep",
    caller: "callChecksum",
    targets: [{ type: "MASTestApp.MastgCrypto.Legacy.Checksum", prefix: "MASTestApp.MastgCrypto.Legacy.Checksum.of(" }],
    expected: 3028871706,
  },
  {
    label: "Date",
    description: "Foundation.Date.init(timeIntervalSinceNow:), a Double argument",
    caller: "callDate",
    targets: [{ type: "Foundation.Date", prefix: "Foundation.Date.init(timeIntervalSinceNow:" }],
    expected: 60,
  },
  {
    label: "URL",
    description: "Foundation.URL.init(string:), a String argument",
    caller: "callURL",
    targets: [{ type: "Foundation.URL", prefix: "Foundation.URL.init(string:" }],
    expected: 13,
  },
  {
    label: "MD5",
    description: "CryptoKit.Insecure.MD5: init(), update(data:), finalize()",
    caller: "callMD5",
    targets: [{ type: "CryptoKit.Insecure.MD5", prefix: "CryptoKit.Insecure.MD5." }],
    expected: 0x21,
  },
  {
    label: "SymmetricKey",
    description: "CryptoKit.SymmetricKey.init(size:)",
    caller: "callSymmetricKey",
    targets: [{ type: "CryptoKit.SymmetricKey", prefix: "CryptoKit.SymmetricKey.init(size:" }],
    expected: 256,
  },
  {
    label: "Data.write",
    description: "Foundation.Data.write(to:options:), which throws",
    caller: "callDataWrite",
    targets: [{ type: "Foundation.Data", prefix: "Foundation.Data.write(to:" }],
    expected: 1,
  },
  {
    label: "HMAC",
    description: "CryptoKit.HMAC<SHA256>.authenticationCode(for:using:), generic over its hash function and its data",
    caller: "callHMAC",
    targets: [{ type: "CryptoKit.HMAC", module: "CryptoKit", prefix: "CryptoKit.HMAC.authenticationCode" }],
    expected: 202,
  },
];

rpc.exports = {
  ready(): boolean {
    return appTypesLoaded();
  },

  async run(): Promise<Record<string, unknown>> {
    const catalog: CatalogReport[] = CATALOG.map((entry) => {
      try {
        return catalogProbe(entry);
      } catch (e) {
        return { label: entry.label, caller: entry.caller, ok: false, error: String(e) };
      }
    });
    const specialCases: ProbeReport[] = [];
    for (const spec of SPECIAL_CASES) {
      try {
        specialCases.push(await probe(spec));
      } catch (e) {
        const { label, description, caller, expected } = spec;
        specialCases.push({ label, description, caller, expected, ok: false, error: String(e) });
      }
    }
    let env: Record<string, unknown>;
    try {
      env = environment();
    } catch (e) {
      env = { error: String(e) };
    }
    return { environment: env, layouts: STRUCTS.map(structLayout), catalog, specialCases };
  },
};
