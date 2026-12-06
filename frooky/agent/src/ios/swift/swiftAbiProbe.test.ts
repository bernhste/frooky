import Swift from "frida-swift-bridge";
import type { TargetStructDescriptor } from "frida-swift-bridge/dist/abi/metadata.js";
import { ContextDescriptorKind } from "frida-swift-bridge/dist/abi/metadatavalues.js";
import { tryDemangleSymbol } from "frida-swift-bridge/dist/lib/symbols.js";
import { Struct } from "frida-swift-bridge/dist/lib/types.js";
import { loadedTypeDescriptors, qualifiedTypeName, SwiftTypeDescriptor } from "./swiftTypeDescriptors";

// Diagnostics for frooky's mapping of the Swift calling convention: where Apple's Swift APIs are, and in which registers
// the compiler passes Swift values. Each probe hooks functions with a plain Interceptor, calls a `call...` function of
// the target app's MastgSwiftApis that calls them, and logs, as JSON, the functions it found (in the symbol table or
// the exports), whether each was entered, and its registers on entry. A probe only fails if the app's function can't
// be called or returns another value; its findings are in the test's `output` of the test results.
// The listener probes count how often each of several listeners on one function sees a call, with Frida's Interceptor
// and with the Swift bridge's.

// how long a probe calls the app's function until every hooked function was entered and left: some of the functions a
// probe hooks aren't called by the app's function, e.g. the other overloads of `URL.init(string:...)`
const PROBE_MS = 3000;
// the timeout of a probe's test, above PROBE_MS
const PROBE_TEST_TIMEOUT_MS = PROBE_MS + 10_000;

// the registers a function returns its result in, if it doesn't return it through the address in x8
const RETURN_X_REGISTERS = ["x0", "x1", "x2", "x3"];
const RETURN_D_REGISTERS = ["d0", "d1"];
// how many bytes of an indirect result a probe logs, from the address x8 held on entry
const INDIRECT_RESULT_BYTES = 16;

const X_REGISTERS = ["x0", "x1", "x2", "x3", "x4", "x5", "x6", "x7", "x8", "x20", "x21"];
const D_REGISTERS = ["d0", "d1", "d2", "d3"];

let descriptorsByName: Map<string, SwiftTypeDescriptor> | undefined;

function typeDescriptor(qualifiedName: string): SwiftTypeDescriptor | undefined {
  descriptorsByName ??= new Map(
    loadedTypeDescriptors().map((descriptor) => [qualifiedTypeName(descriptor) ?? descriptor.getFullTypeName(), descriptor]),
  );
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

// Hooks the functions of `targets`, calls the app's `callerName` until each was entered and left on this thread or
// PROBE_MS passed, logs what it found and returns what the app's function returned. On leave, it logs the result
// registers and the bytes at the address x8 held on entry, where a function writes a result it returns indirectly.
async function probe(label: string, callerName: string, targets: ProbeTarget[]): Promise<number> {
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
  const report = {
    label,
    caller: callerName,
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
  console.log(`swift-abi-probe ${JSON.stringify(report, null, 2)}`);
  return result;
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

// how long a listener probe calls a function until each listener saw a call
const LISTENER_PROBE_MS = 1000;
// how many listeners the listener probes attach to one function
const LISTENER_COUNTS = [1, 2, 3, 4];
// the timeout of a listener probe's test: each count, attached in one transaction and with a flush after each listener
const LISTENER_TEST_TIMEOUT_MS = LISTENER_COUNTS.length * 2 * LISTENER_PROBE_MS + 10_000;

type ListenerKind = "Interceptor" | "Swift.Interceptor";
type ListenerCallback = (this: InvocationContext, arg: never) => void;
type ListenerCallbacks = { onEnter?: ListenerCallback; onLeave?: ListenerCallback };

// A function a listener probe hooks, how it calls the function and what the call returns
type ListenerTarget = { label: string; address: NativePointer; call: () => number; expected: number };

type ListenerRun = {
  listeners: number;
  attached: "in one transaction" | "with a flush after each";
  calls: number;
  // per listener, how many calls on this thread it saw
  enters: number[];
  leaves: number[];
  // whether a listener found the property another listener set on `this` in the same call
  sharedThis: boolean;
  // what the callbacks the Swift bridge passes to Interceptor.attach() threw; not rethrown
  errors: string[];
  results: number[];
};

function swiftFunction(type: string, identifier: string, prefix: string): NativePointer {
  const [fn] = findFunctions(moduleOfType(type), identifier, prefix);
  if (!fn) throw new Error(`No function ${prefix}...) of ${type}`);
  return fn.address;
}

// `MastgTest.passBool(true)` called with a NativeFunction from the test's thread, as the tests of SwiftHookManager call it
function passBoolTarget(): ListenerTarget {
  const address = swiftFunction("MASTestApp.MastgTest", "8passBool", "MASTestApp.MastgTest.passBool(");
  const passBool = new NativeFunction(address, "bool", ["bool"]);
  return { label: "MastgTest.passBool(true), called from the test's thread", address, call: () => Number(passBool(1)), expected: 1 };
}

// `MastgSwiftApis.passMixed(_:)` called by the app's compiled code, `callPassMixed()`
function passMixedTarget(): ListenerTarget {
  const address = swiftFunction("MASTestApp.MastgSwiftApis", "9passMixed", "MASTestApp.MastgSwiftApis.passMixed(");
  return { label: "MastgSwiftApis.passMixed(_:), called by the app's callPassMixed()", address, call: appCaller("callPassMixed"), expected: 8 };
}

function recordingErrors(callback: ListenerCallback | undefined, errors: string[]): ListenerCallback | undefined {
  if (!callback) return undefined;
  return function (this: InvocationContext, arg: never) {
    try {
      callback.call(this, arg);
    } catch (e) {
      errors.push(String(e));
    }
  };
}

// Records what the callbacks throw that the Swift bridge passes to Interceptor.attach() until the returned function
// restores Interceptor.attach()
function recordBridgeErrors(errors: string[]): () => void {
  const interceptor = Interceptor as unknown as { attach: (target: NativePointer, callbacks: ListenerCallbacks) => InvocationListener };
  const attach = interceptor.attach;
  interceptor.attach = (target, callbacks) =>
    attach.call(Interceptor, target, { onEnter: recordingErrors(callbacks.onEnter, errors), onLeave: recordingErrors(callbacks.onLeave, errors) });
  if (interceptor.attach === attach) errors.push("Interceptor.attach() can't be replaced, so errors aren't recorded");
  return () => (interceptor.attach = attach);
}

// Attaches `count` listeners of `kind` to the function of `target` and calls it until each listener saw a call on this
// thread or LISTENER_PROBE_MS passed
async function probeListeners(target: ListenerTarget, kind: ListenerKind, count: number, flushEach: boolean): Promise<ListenerRun> {
  const threadId = Process.getCurrentThreadId();
  const enters: number[] = Array(count).fill(0);
  const leaves: number[] = Array(count).fill(0);
  const errors: string[] = [];
  let sharedThis = false;
  const listeners: InvocationListener[] = [];
  const restoreAttach = kind === "Swift.Interceptor" ? recordBridgeErrors(errors) : () => undefined;
  try {
    for (let i = 0; i < count; i++) {
      const callbacks = {
        onEnter(this: InvocationContext) {
          if (this.threadId !== threadId) return;
          if (this.probeListener !== undefined) sharedThis = true;
          this.probeListener = i;
          enters[i]++;
        },
        onLeave(this: InvocationContext) {
          if (this.threadId === threadId) leaves[i]++;
        },
      };
      listeners.push(kind === "Interceptor" ? Interceptor.attach(target.address, callbacks) : Swift.Interceptor.attach(target.address, callbacks));
      if (flushEach) Interceptor.flush();
    }
  } finally {
    restoreAttach();
  }
  Interceptor.flush();
  const results = new Set<number>();
  let calls = 0;
  try {
    const deadline = Date.now() + LISTENER_PROBE_MS;
    do {
      results.add(target.call());
      calls++;
      if ([...enters, ...leaves].every((seen) => seen > 0)) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    } while (Date.now() < deadline);
  } finally {
    listeners.forEach((listener) => listener.detach());
    Interceptor.flush();
  }
  return {
    listeners: count,
    attached: flushEach ? "with a flush after each" : "in one transaction",
    calls,
    enters,
    leaves,
    sharedThis,
    errors,
    results: [...results],
  };
}

// Runs probeListeners() for each of LISTENER_COUNTS, attached in one transaction and with a flush after each, logs the
// runs and returns them
async function probeListenerCounts(target: ListenerTarget, kind: ListenerKind): Promise<ListenerRun[]> {
  const runs: ListenerRun[] = [];
  for (const count of LISTENER_COUNTS) {
    for (const flushEach of [false, true]) runs.push(await probeListeners(target, kind, count, flushEach));
  }
  console.log(`swift-abi-probe ${JSON.stringify({ label: "listeners", target: target.label, kind, runs })}`);
  return runs;
}

describe("Swift ABI probe (diagnostics, see the test output)", () => {
  it("logs the layout and module of the structs the probes pass", () => {
    const structs = [
      "MASTestApp.MastgMixed",
      "Foundation.Date",
      "Foundation.URL",
      "Foundation.Data",
      "CryptoKit.Insecure.MD5",
      "CryptoKit.SymmetricKey",
    ];
    const layouts = structs.map(structLayout);
    console.log(`swift-abi-probe ${JSON.stringify({ arch: Process.arch, layouts }, null, 2)}`);

    expect(layouts[0]).toMatchObject({ size: 16, pod: true });
  });

  it(
    "a struct of a Double and an Int, as argument and return value",
    async () => {
      expect(
        await probe("MastgMixed by value", "callPassMixed", [{ type: "MASTestApp.MastgSwiftApis", prefix: "MASTestApp.MastgSwiftApis.passMixed(" }]),
      ).toBe(8);
    },
    PROBE_TEST_TIMEOUT_MS,
  );

  it(
    "an instance method of a struct, whose struct is self",
    async () => {
      expect(await probe("self of a struct", "callScaled", [{ type: "MASTestApp.MastgMixed", prefix: "MASTestApp.MastgMixed.scaled(" }])).toBe(12);
    },
    PROBE_TEST_TIMEOUT_MS,
  );

  it(
    "a static method of a type nested two levels deep",
    async () => {
      expect(
        await probe("nested type", "callChecksum", [
          { type: "MASTestApp.MastgCrypto.Legacy.Checksum", prefix: "MASTestApp.MastgCrypto.Legacy.Checksum.of(" },
        ]),
      ).toBe(3028871706);
    },
    PROBE_TEST_TIMEOUT_MS,
  );

  it(
    "Foundation.Date.init(timeIntervalSinceNow:), a Double argument",
    async () => {
      expect(await probe("Date", "callDate", [{ type: "Foundation.Date", prefix: "Foundation.Date.init(timeIntervalSinceNow:" }])).toBe(60);
    },
    PROBE_TEST_TIMEOUT_MS,
  );

  it(
    "Foundation.URL.init(string:), a String argument",
    async () => {
      expect(await probe("URL", "callURL", [{ type: "Foundation.URL", prefix: "Foundation.URL.init(string:" }])).toBe(13);
    },
    PROBE_TEST_TIMEOUT_MS,
  );

  it(
    "CryptoKit.Insecure.MD5: init(), update(data:), finalize()",
    async () => {
      expect(await probe("MD5", "callMD5", [{ type: "CryptoKit.Insecure.MD5", prefix: "CryptoKit.Insecure.MD5." }])).toBe(0x21);
    },
    PROBE_TEST_TIMEOUT_MS,
  );

  it(
    "CryptoKit.SymmetricKey.init(size:)",
    async () => {
      expect(await probe("SymmetricKey", "callSymmetricKey", [{ type: "CryptoKit.SymmetricKey", prefix: "CryptoKit.SymmetricKey.init(size:" }])).toBe(
        256,
      );
    },
    PROBE_TEST_TIMEOUT_MS,
  );

  it(
    "Foundation.Data.write(to:options:), which throws",
    async () => {
      expect(await probe("Data.write", "callDataWrite", [{ type: "Foundation.Data", prefix: "Foundation.Data.write(to:" }])).toBe(1);
    },
    PROBE_TEST_TIMEOUT_MS,
  );
});

describe("Swift listener probe (diagnostics, see the test output)", () => {
  for (const kind of ["Interceptor", "Swift.Interceptor"] as const) {
    for (const [name, target] of [
      ["MastgTest.passBool(_:) from the test's thread", passBoolTarget],
      ["MastgSwiftApis.passMixed(_:) from the app's code", passMixedTarget],
    ] as const) {
      it(
        `${kind}.attach(): 1 to 4 listeners on ${name}`,
        async () => {
          const probed = target();
          const runs = await probeListenerCounts(probed, kind);

          expect(runs.map((run) => run.results)).toEqual(runs.map(() => [probed.expected]));
        },
        LISTENER_TEST_TIMEOUT_MS,
      );
    }
  }
});
