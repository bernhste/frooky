import type { TargetStructDescriptor } from "frida-swift-bridge/dist/abi/metadata.js";
import { ContextDescriptorKind } from "frida-swift-bridge/dist/abi/metadatavalues.js";
import { tryDemangleSymbol } from "frida-swift-bridge/dist/lib/symbols.js";
import { Struct } from "frida-swift-bridge/dist/lib/types.js";
import { loadedTypeDescriptors, qualifiedTypeName, SwiftTypeDescriptor } from "../../src/ios/swift/swiftTypeDescriptors";

// The Swift ABI probe, a Frida script in the iOS target app: where Apple's Swift APIs are, and in which registers and
// memory the compiler passes Swift values, see docs/swift-abi.md. Each probe hooks functions with a plain Interceptor,
// calls a `call...` function of the app's MastgSwiftApis that calls them, and reports the functions it found (in the
// symbol table or the exports), whether each was entered, its registers on entry and leave, and the bytes at the
// address x8 held on entry. runSwiftAbiProbe.ts loads it and calls `run()` through RPC.

// how long a probe calls the app's function until every hooked function was entered and left: some of the functions a
// probe hooks aren't called by the app's function, e.g. the other overloads of `URL.init(string:...)`
const PROBE_MS = 3000;

// the registers a function returns its result in, if it doesn't return it through the address in x8
const RETURN_X_REGISTERS = ["x0", "x1", "x2", "x3"];
const RETURN_D_REGISTERS = ["d0", "d1"];
// how many bytes of an indirect result a probe logs, from the address x8 held on entry
const INDIRECT_RESULT_BYTES = 16;

const X_REGISTERS = ["x0", "x1", "x2", "x3", "x4", "x5", "x6", "x7", "x8", "x20", "x21"];
const D_REGISTERS = ["d0", "d1", "d2", "d3"];

// the probe's functions are in this type of the app
const APP_TYPE = "MASTestApp.MastgSwiftApis";

// read once the app's types are loaded, see `ready()`
let descriptorsByName: Map<string, SwiftTypeDescriptor> | undefined;

function loadedDescriptorsByName(): Map<string, SwiftTypeDescriptor> {
  return new Map(loadedTypeDescriptors().map((descriptor) => [qualifiedTypeName(descriptor) ?? descriptor.getFullTypeName(), descriptor]));
}

function typeDescriptor(qualifiedName: string): SwiftTypeDescriptor | undefined {
  descriptorsByName ??= loadedDescriptorsByName();
  return descriptorsByName.get(qualifiedName);
}

// the module that defines a type, e.g. the app's for `MASTestApp.MastgSwiftApis`
function moduleOfType(qualifiedName: string): Module {
  const descriptor = typeDescriptor(qualifiedName);
  if (!descriptor) throw new Error(`No loaded Swift type ${qualifiedName}`);
  return Process.getModuleByAddress(descriptor.handle);
}

type FoundFunction = { module: string; source: string; mangled: string; demangled: string; address: NativePointer };

// The functions of `module` whose demangled name, without `static `, starts with `prefix`, from its symbol table and its
// exports. `identifier`, e.g. `4Date`, is in their mangled names: a cheap check before demangling.
function findFunctions(module: Module, identifier: string, prefix: string): FoundFunction[] {
  const found = new Map<string, FoundFunction>();
  const sources: [string, { name: string; address: NativePointer }[]][] = [
    ["symbol table", module.enumerateSymbols()],
    ["exports", module.enumerateExports().filter((exported) => exported.type === "function")],
  ];
  for (const [source, entries] of sources) {
    for (const { name, address } of entries) {
      if (!name.includes(identifier)) continue;
      const demangled = tryDemangleSymbol(name);
      if (!demangled || !demangled.replace(/^static /, "").startsWith(prefix)) continue;
      const existing = found.get(address.toString());
      if (existing) {
        if (!existing.source.includes(source)) existing.source += ` and ${source}`;
        continue;
      }
      found.set(address.toString(), { module: module.name, source, mangled: name, demangled, address });
    }
  }
  return [...found.values()];
}

function registersOf(context: CpuContext, xRegisters: string[], dRegisters: string[]): Record<string, string | number> {
  const registers = context as unknown as Record<string, NativePointer | number>;
  return Object.fromEntries([...xRegisters.map((name) => [name, registers[name].toString()]), ...dRegisters.map((name) => [name, registers[name]])]);
}

// The bytes at `address` as hex, e.g. of the result a function wrote to the address it got in x8, or why there are none.
// Reads without Process.findRangeByAddress(), which doesn't find the thread stacks in the iOS Simulator.
function bytesAt(address: NativePointer, length: number): string {
  try {
    return [...new Uint8Array(address.readByteArray(length)!)].map((byte) => byte.toString(16).padStart(2, "0")).join(" ");
  } catch (e) {
    return String(e);
  }
}

type Leave = { registersOnLeave: Record<string, string | number>; bytesAtX8OfEntry: string };

// The function `static MASTestApp.MastgSwiftApis.<name>() -> Swift.Int` of the target app
function appCaller(name: string): () => number {
  // findFunctions() compares the demangled name without `static `
  const demangled = `MASTestApp.MastgSwiftApis.${name}() -> Swift.Int`;
  const [caller] = findFunctions(moduleOfType("MASTestApp.MastgSwiftApis"), name, demangled);
  if (!caller) throw new Error(`No function ${demangled} in the target app`);
  const call = new NativeFunction(caller.address, "int64", []);
  return () => call().toNumber();
}

// The type's own name as a mangled symbol has it, prefixed with its length, e.g. `3MD5` for `CryptoKit.Insecure.MD5`
function mangledIdentifier(qualifiedName: string): string {
  const name = qualifiedName.slice(qualifiedName.lastIndexOf(".") + 1);
  return `${name.length}${name}`;
}

// A function to look for: in the module that defines `type`, those whose demangled name starts with `prefix`
type ProbeTarget = { type: string; prefix: string };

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
  const caller = appCaller(callerName);
  const functions = targets.flatMap(({ type, prefix }) => findFunctions(moduleOfType(type), mangledIdentifier(type), prefix));
  const entries = new Map<string, Record<string, string | number>>();
  const leaves = new Map<string, Leave>();
  const threadId = Process.getCurrentThreadId();
  const listeners = functions.map((fn) =>
    Interceptor.attach(fn.address, {
      onEnter() {
        if (this.threadId !== threadId || entries.has(fn.mangled)) return;
        entries.set(fn.mangled, registersOf(this.context, X_REGISTERS, D_REGISTERS));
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
      ...leaves.get(mangled),
    })),
  };
}

// The layout of a struct from its value witness table, and the module that defines it
function structLayout(qualifiedName: string): Record<string, unknown> {
  const descriptor = typeDescriptor(qualifiedName);
  if (!descriptor) return { type: qualifiedName, found: false };
  const module = Process.findModuleByAddress(descriptor.handle);
  // the CPU subtype in the Mach-O header: 2 is arm64e, whose pointers are signed
  const cpuSubtype = module ? module.base.add(8).readU32() & 0xff : undefined;
  try {
    if (descriptor.getKind() !== ContextDescriptorKind.Struct) return { type: qualifiedName, kind: descriptor.getKind() };
    const metadata = new Struct(descriptor as TargetStructDescriptor, {}).$metadata;
    const { size, stride } = metadata.getTypeLayout();
    const { flags } = metadata.getValueWitnesses();
    return {
      type: qualifiedName,
      module: module?.path,
      cpuSubtype,
      size,
      stride,
      pod: flags.isPOD,
      bitwiseTakable: flags.isBitwiseTakable,
      inline: flags.isInlineStorage,
    };
  } catch (e) {
    return { type: qualifiedName, module: module?.path, cpuSubtype, error: String(e) };
  }
}

// the structs the probes pass, whose layouts the report lists
const STRUCTS = ["MASTestApp.MastgMixed", "Foundation.Date", "Foundation.URL", "Foundation.Data", "CryptoKit.Insecure.MD5", "CryptoKit.SymmetricKey"];

const PROBES: Probe[] = [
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
];

rpc.exports = {
  // Whether the app's Swift types are loaded: a spawned app loads them while it starts
  ready(): boolean {
    if (descriptorsByName?.has(APP_TYPE)) return true;
    descriptorsByName = loadedDescriptorsByName();
    return descriptorsByName.has(APP_TYPE);
  },

  async run(): Promise<Record<string, unknown>> {
    const probes: ProbeReport[] = [];
    for (const spec of PROBES) {
      try {
        probes.push(await probe(spec));
      } catch (e) {
        const { label, description, caller, expected } = spec;
        probes.push({ label, description, caller, expected, ok: false, error: String(e) });
      }
    }
    return { arch: Process.arch, frida: Frida.version, layouts: STRUCTS.map(structLayout), probes };
  },
};
