import Java from "frida-java-bridge";
import type { CallCounts } from "../shared/hook/retiredCalls";
import { getApi, getArtMethodSpec } from "frida-java-bridge/lib/android.js";
import { registerTestClass } from "./decoders/utils/registerTestClass";
import { countCalls, RetiredReplacements } from "./hook/retiredReplacements";
import { HANG_TIMEOUT_MS, waitUntil } from "../shared/testSupport";
import { sleepMilliseconds } from "../shared/utils";
import {
  compileFaultInRange,
  descriptorToClassName,
  enumerateLoadedClassNames,
  installJavaHook,
  loadJvmti,
  repairAccessFlags,
  resolveArtMethod,
  revertJavaHook,
  waitForRunningGc,
} from "./javaBridgeWorkarounds";

const kAccNative = 0x0100;
const kAccPreCompiled = 0x00800000;
const kAccCompileDontBother = 0x02000000;
const kAccIntrinsic = 0x80000000;
const JAVA_MODIFIERS_MASK = 0xffff;

type Mangled = {
  _m: { hookedMethodId: NativePointer; replacementMethodId: NativePointer; interceptor?: { quickCodeAddress: NativePointer } | null };
};

// unhooks like JavaHookManager: an app thread can still be inside a hook the test reverts
const retiredReplacements = new RetiredReplacements();

// the access flags of an ArtMethod, at the offset frida-java-bridge uses
function accessFlagsOf(artMethod: NativePointer): number {
  return artMethod.add(getArtMethodSpec(Java.vm).offset.accessFlags).readU32() >>> 0;
}

describe("loadJvmti()", () => {
  it("creates the bridge's functions with options of its own only while the plugin loads", () => {
    const original = NativeFunction;
    const optionsOf: unknown[] = [];
    const recorded = new Proxy(original, {
      construct: (target, args) => {
        optionsOf.push(args[3]);
        return Reflect.construct(target, args);
      },
    });
    const scope = globalThis as unknown as { NativeFunction: NativeFunctionConstructor };
    const getpid = Module.getGlobalExportByName("getpid");
    let pid = 0;
    scope.NativeFunction = recorded;
    try {
      loadJvmti({
        get jvmti() {
          new NativeFunction(getpid, "int", [], { exceptions: "steal" });
          pid = new NativeFunction(getpid, "int", [])();
          return null;
        },
      });
      expect(NativeFunction).toBe(recorded);
    } finally {
      scope.NativeFunction = original;
    }

    expect(pid).toBe(Process.id);
    expect(optionsOf).toEqual([{ exceptions: "steal" }, { exceptions: "propagate" }]);
  });
});

describe("array types of constructors with generic parameters", () => {
  it("have the names of the arrays, so that a hooked constructor with primitive arrays can be called", () => {
    const Spec = Java.use("android.security.keystore.KeyGenParameterSpec");
    const constructor: Java.Method = Spec.$init.overloads[0];
    const names = constructor.argumentTypes.map((type) => type.className!);
    expect(names).toContain("java.util.Set");
    expect(names).toContain("[Ljava.lang.String;");
    expect(names.filter((name) => /^\[L(\[|[a-z]+;)/.test(name))).toEqual([]);
    const Builder = Java.use("android.security.keystore.KeyGenParameterSpec$Builder");
    const replacementCalls: CallCounts = { inFlight: 0, finished: 0 };
    let calls = 0;
    installJavaHook(
      constructor,
      countCalls(replacementCalls, function (...args: any[]) {
        calls++;
        return constructor.apply(this, args);
      }),
    );
    try {
      expect(Builder.$new("alias", 4).build().getKeystoreAlias()).toBe("alias");
      expect(calls).toBe(1);
    } finally {
      retiredReplacements.revert(constructor, replacementCalls);
    }
  });
});

describe("repairAccessFlags()", () => {
  it("makes a hooked intrinsic and its replacement plain methods the JIT doesn't compile, until it is unhooked", () => {
    // an intrinsic on Android 15 to 17 that the app hardly calls
    const bitCount = Java.use("java.lang.Integer").bitCount.overload("int");
    const bitCountArtMethod = resolveArtMethod(bitCount);
    expect(bitCountArtMethod).not.toBeNull();
    if (!bitCountArtMethod) return;
    const flagsBefore = accessFlagsOf(bitCountArtMethod);
    expect((flagsBefore & kAccIntrinsic) >>> 0).toBe(kAccIntrinsic);
    const replacementCalls: CallCounts = { inFlight: 0, finished: 0 };
    let calls = 0;
    installJavaHook(
      bitCount,
      countCalls(replacementCalls, function (value: number): number {
        calls++;
        return bitCount.call(this, value);
      }),
    );
    try {
      repairAccessFlags(bitCount, "java.lang.Integer.bitCount");
      const { hookedMethodId, replacementMethodId } = (bitCount.implementation as unknown as Mangled)._m;
      const hookedFlags = accessFlagsOf(hookedMethodId);
      const replacementFlags = accessFlagsOf(replacementMethodId);
      expect((hookedFlags & (kAccIntrinsic | kAccCompileDontBother)) >>> 0).toBe(kAccCompileDontBother);
      expect(hookedFlags & JAVA_MODIFIERS_MASK).toBe(flagsBefore & JAVA_MODIFIERS_MASK);
      expect((replacementFlags & (kAccIntrinsic | kAccPreCompiled | kAccCompileDontBother | kAccNative)) >>> 0).toBe(
        kAccCompileDontBother | kAccNative,
      );

      const results = new Set<number>();
      for (let i = 0; i < 1000; i++) results.add(Java.use("java.lang.Integer").bitCount(0xff));
      expect([...results]).toEqual([8]);
      expect(calls).toBeGreaterThan(999);
    } finally {
      retiredReplacements.revert(bitCount, replacementCalls);
    }
    expect(accessFlagsOf(bitCountArtMethod)).toBe(flagsBefore);
  });
});

// 0: no GC seen, 1: a GC is held while it works, 2: it went on
const gcState = Memory.alloc(4);
// set by the test to let the held GC go on
const gcGo = Memory.alloc(4);
// kept alive for the whole file: the Interceptor may still touch a function after detach()
const gcHolder = new CModule(
  `
#include <glib.h>
#include <gum/guminterceptor.h>

extern volatile int gc_state;
extern volatile int gc_go;

void
on_enter (GumInvocationContext * ic)
{
  if (gc_state == 0)
  {
    gc_state = 1;
    while (!gc_go)
      g_usleep (1000);
    gc_state = 2;
  }
}
`,
  { gc_state: gcState, gc_go: gcGo },
);

// Called while the collector works: ConcurrentCopying, or MarkCompact, which Android uses where the kernel supports it.
const PROCESS_MARK_STACK_FUNCTIONS = [
  "_ZN3art2gc9collector17ConcurrentCopying16ProcessMarkStackEv",
  "_ZN3art2gc9collector11MarkCompact16ProcessMarkStackEv",
].flatMap((symbol) => Process.getModuleByName("libart.so").findSymbolByName(symbol) ?? []);

describe("waitForRunningGc()", () => {
  (PROCESS_MARK_STACK_FUNCTIONS.length > 0 ? it : it.skip)(
    "returns once a running GC has finished",
    async () => {
      gcState.writeInt(0);
      gcGo.writeInt(0);
      const callbacks = { onEnter: gcHolder.on_enter } as unknown as InvocationListenerCallbacks;
      const listeners = PROCESS_MARK_STACK_FUNCTIONS.map((address) => Interceptor.attach(address, callbacks));
      try {
        // SIGUSR1 makes ART's signal catcher thread collect garbage. The listeners are only committed once no thread runs
        // a JS callback, so until a GC runs into one.
        const kill = new NativeFunction(Process.getModuleByName("libc.so").getExportByName("kill"), "int", ["int", "int"]);
        const SIGUSR1 = 10;
        let lastSignal = 0;
        await waitUntil(
          () => gcState.readInt() !== 0,
          "a GC to run into a listener",
          () => {
            if (Date.now() - lastSignal < 500) return;
            lastSignal = Date.now();
            kill(Process.id, SIGUSR1);
          },
        );
        // held until gcGo
        expect(gcState.readInt()).toBe(1);

        gcGo.writeInt(1);
        expect(waitForRunningGc()).toBe(true);

        expect(gcState.readInt()).toBe(2);
      } finally {
        gcGo.writeInt(1);
        listeners.forEach((listener) => listener.detach());
      }
    },
    HANG_TIMEOUT_MS + 5000,
  );
});

function readBytesHex(address: NativePointer, length: number): string {
  return Array.from(new Uint8Array(address.readByteArray(length)!))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

describe("installJavaHook() / revertJavaHook()", () => {
  it("shares one ArtQuickCodeInterceptor across methods with the same quickCode and survives FIFO revert", () => {
    const StrictMath = Java.use("java.lang.StrictMath");
    const quickCodeOffset = getArtMethodSpec(Java.vm).offset.quickCode;
    const libart = Process.getModuleByName("libart.so");
    const isInLibart = (addr: NativePointer) => addr.compare(libart.base) >= 0 && addr.compare(libart.base.add(libart.size)) < 0;

    const isJavaDebuggable = Boolean(Java.use("dalvik.system.VMRuntime").getRuntime().isJavaDebuggable());
    // Group native StrictMath(double)->double methods by their shared quickCode address.
    // Non-debuggable ART points them at an AOT art_jni_trampoline outside libart.so; debuggable ART may point them at libart.so's generic JNI bridge.
    const byQuickCode = new Map<string, { name: string; method: Java.Method; quickCode: NativePointer }[]>();
    const allByQuickCode = new Map<string, { name: string; method: Java.Method; quickCode: NativePointer }[]>();
    for (const name of ["sin", "cos", "tan", "exp", "log", "sqrt", "cbrt", "sinh", "cosh", "tanh"]) {
      const method = StrictMath[name].overload("double") as Java.Method;
      const artMethod = resolveArtMethod(method);
      if (!artMethod) continue;
      const quickCode = artMethod.add(quickCodeOffset).readPointer();
      const entry = { name, method, quickCode };
      const key = quickCode.toString();
      allByQuickCode.set(key, [...(allByQuickCode.get(key) ?? []), entry]);
      if (!isInLibart(quickCode)) {
        byQuickCode.set(key, [...(byQuickCode.get(key) ?? []), entry]);
      }
    }
    const group =
      [...byQuickCode.values()].find((entries) => entries.length >= 3) ??
      (isJavaDebuggable ? [...allByQuickCode.values()].find((entries) => entries.length >= 3) : undefined);
    expect(group).toBeDefined();
    if (!group) return;

    const [first, second, unhooked] = group;
    const quickCode = first.quickCode;
    const usesQuickCodeInterceptor = !isInLibart(quickCode);
    const originalBytes = readBytesHex(quickCode, 24);
    const firstCalls: CallCounts = { inFlight: 0, finished: 0 };
    const secondCalls: CallCounts = { inFlight: 0, finished: 0 };
    let firstCount = 0;
    let secondCount = 0;

    try {
      installJavaHook(
        first.method,
        countCalls(firstCalls, function (x: number): number {
          firstCount++;
          return first.method.call(this, x);
        }),
      );
      const patchedAfterFirst = readBytesHex(quickCode, 24);
      if (usesQuickCodeInterceptor) {
        expect((first.method.implementation as unknown as Mangled)._m.interceptor).not.toBeNull();
        expect(patchedAfterFirst).not.toBe(originalBytes);
      } else {
        expect((first.method.implementation as unknown as Mangled)._m.interceptor).toBeNull();
      }

      installJavaHook(
        second.method,
        countCalls(secondCalls, function (x: number): number {
          secondCount++;
          return second.method.call(this, x);
        }),
      );
      // second hook reuses the first hook's interceptor without double-patching the trampoline
      expect((second.method.implementation as unknown as Mangled)._m.interceptor).toBeNull();
      expect(readBytesHex(quickCode, 24)).toBe(patchedAfterFirst);

      expect(typeof StrictMath[first.name](0.5)).toBe("number");
      expect(typeof StrictMath[second.name](0.5)).toBe("number");
      expect(typeof StrictMath[unhooked.name](0.5)).toBe("number");
      expect(firstCount).toBe(1);
      expect(secondCount).toBe(1);

      // FIFO revert: reverting the first method keeps the shared interceptor active for the second
      revertJavaHook(first.method);
      expect(readBytesHex(quickCode, 24)).toBe(patchedAfterFirst);
      expect(typeof StrictMath[first.name](0.5)).toBe("number");
      expect(typeof StrictMath[second.name](0.5)).toBe("number");
      expect(typeof StrictMath[unhooked.name](0.5)).toBe("number");
      expect(firstCount).toBe(1);
      expect(secondCount).toBe(2);

      // Reverting the last method restores the exact original trampoline bytes
      revertJavaHook(second.method);
      expect(readBytesHex(quickCode, 24)).toBe(originalBytes);
      expect(typeof StrictMath[first.name](0.5)).toBe("number");
      expect(typeof StrictMath[second.name](0.5)).toBe("number");
      expect(typeof StrictMath[unhooked.name](0.5)).toBe("number");
      expect(firstCount).toBe(1);
      expect(secondCount).toBe(2);
    } finally {
      if (first.method.implementation !== null) revertJavaHook(first.method);
      if (second.method.implementation !== null) revertJavaHook(second.method);
    }
  });

  it("cleans up a half-installed replacement when setting implementation throws", () => {
    const method = Java.use("java.lang.Long").reverseBytes.overload("long").clone();
    const internal = method as Java.Method & { _r?: unknown };
    let failNextSet = true;
    Object.defineProperty(method, "implementation", {
      configurable: true,
      get() {
        return internal._r ?? null;
      },
      set(fn: Java.MethodImplementation | null) {
        if (fn !== null && failNextSet) {
          failNextSet = false;
          // Simulate frida-java-bridge setting `this._r` before `mangler.replace()` throws.
          internal._r = { _m: { hookedMethodId: method.handle, originalMethod: null, revert: () => {} } };
          throw new Error("patch failed");
        }
        delete (method as { implementation?: unknown }).implementation;
        method.implementation = fn;
      },
    });

    try {
      expect(() =>
        installJavaHook(method, function (x: unknown) {
          return method.call(this, x);
        }),
      ).toThrow("patch failed");
      expect(method.implementation).toBeNull();

      let hookedCalls = 0;
      installJavaHook(method, function (x: unknown) {
        hookedCalls++;
        return method.call(this, x);
      });
      expect(Java.use("java.lang.Long").reverseBytes(1).toString()).toBe("72057594037927936");
      expect(hookedCalls).toBe(1);
    } finally {
      delete (method as { implementation?: unknown }).implementation;
      if (method.implementation !== null) revertJavaHook(method);
    }
  });

  it("emits real memory loads for both ends of the ArtMethod range in fault_in_range", () => {
    const faultIn = compileFaultInRange();
    const buf = Memory.alloc(32);
    buf.writeU8(0x5a);
    buf.add(31).writeU8(0xa5);

    expect(faultIn(NULL, 32)).toBe(0);
    expect(faultIn(buf, 0)).toBe(0);
    expect(faultIn(buf, 32)).toBe(0xff);
  });

  it("retries after faulting in ArtMethod pointers when userfaultfd GC triggers a transient access violation", () => {
    const api = getApi() as ({ isUserfaultfdGcActive?: boolean } & Record<string, unknown>) | null;
    expect(api).not.toBeNull();
    if (!api) return;
    const originalUffd = api.isUserfaultfdGcActive;
    const method = Java.use("java.lang.Long").reverseBytes.overload("long").clone();
    const internal = method as Java.Method & { _r?: unknown };
    let attempts = 0;
    Object.defineProperty(method, "implementation", {
      configurable: true,
      get() {
        return internal._r ?? null;
      },
      set(fn: Java.MethodImplementation | null) {
        if (fn === null) {
          internal._r = undefined;
          return;
        }
        if (++attempts === 1) {
          internal._r = {
            _m: { hookedMethodId: method.handle, replacementMethodId: method.handle, originalMethod: null, revert: () => {} },
          };
          throw new Error(`access violation accessing ${method.handle}`);
        }
        delete (method as { implementation?: unknown }).implementation;
        method.implementation = fn;
      },
    });

    api.isUserfaultfdGcActive = true;
    try {
      let hookedCalls = 0;
      installJavaHook(method, function (x: unknown) {
        hookedCalls++;
        return method.call(this, x);
      });
      repairAccessFlags(method, "java.lang.Long.reverseBytes");
      expect(attempts).toBe(2);
      expect(Java.use("java.lang.Long").reverseBytes(1).toString()).toBe("72057594037927936");
      expect(hookedCalls).toBe(1);

      revertJavaHook(method);
      expect(method.implementation).toBeNull();
    } finally {
      api.isUserfaultfdGcActive = originalUffd;
      delete (method as { implementation?: unknown }).implementation;
      if (method.implementation !== null) revertJavaHook(method);
    }
  });

  it("re-hooks boot and dynamically loaded methods while concurrent GCs run", async () => {
    const DynamicTarget = registerTestClass({
      name: `com.frooky.test.LinearAllocHookTarget${Date.now()}`,
      methods: {
        doubleValue: { returnType: "int", argumentTypes: ["int"], implementation: (x: number) => x * 2 },
      },
    });
    const dynamicInstance = DynamicTarget.$new();
    const dynamicMethod = DynamicTarget.doubleValue.overload("int") as Java.Method;
    const bootMethod = Java.use("java.lang.Long").reverseBytes.overload("long") as Java.Method;
    const kill = new NativeFunction(Process.getModuleByName("libc.so").getExportByName("kill"), "int", ["int", "int"]);
    const SIGUSR1 = 10;

    try {
      for (let round = 0; round < 8; round++) {
        kill(Process.id, SIGUSR1);
        let bootCalls = 0;
        let dynamicCalls = 0;
        installJavaHook(bootMethod, function (x: unknown) {
          bootCalls++;
          return bootMethod.call(this, x);
        });
        repairAccessFlags(bootMethod, "java.lang.Long.reverseBytes");
        installJavaHook(dynamicMethod, function (x: number) {
          dynamicCalls++;
          return dynamicMethod.call(this, x);
        });
        repairAccessFlags(dynamicMethod, `${DynamicTarget.$className}.doubleValue`);

        expect(Java.use("java.lang.Long").reverseBytes(1).toString()).toBe("72057594037927936");
        expect(dynamicInstance.doubleValue(21)).toBe(42);
        expect(bootCalls).toBe(1);
        expect(dynamicCalls).toBe(1);

        revertJavaHook(dynamicMethod);
        revertJavaHook(bootMethod);
        expect(bootMethod.implementation).toBeNull();
        expect(dynamicMethod.implementation).toBeNull();
        await sleepMilliseconds(5);
      }
    } finally {
      if (dynamicMethod.implementation !== null) revertJavaHook(dynamicMethod);
      if (bootMethod.implementation !== null) revertJavaHook(bootMethod);
    }
  }, 15_000);
});

describe("descriptorToClassName()", () => {
  it("converts object, array, inner and primitive JNI descriptors to Class.getName() format", () => {
    expect(descriptorToClassName("Ljava/lang/String;")).toBe("java.lang.String");
    expect(descriptorToClassName("Lcom/example/Outer$Inner;")).toBe("com.example.Outer$Inner");
    expect(descriptorToClassName("[Ljava/lang/String;")).toBe("[Ljava.lang.String;");
    expect(descriptorToClassName("[[I")).toBe("[[I");
    expect(descriptorToClassName("[B")).toBe("[B");
    expect(descriptorToClassName("Z")).toBe("boolean");
    expect(descriptorToClassName("B")).toBe("byte");
    expect(descriptorToClassName("C")).toBe("char");
    expect(descriptorToClassName("S")).toBe("short");
    expect(descriptorToClassName("I")).toBe("int");
    expect(descriptorToClassName("J")).toBe("long");
    expect(descriptorToClassName("F")).toBe("float");
    expect(descriptorToClassName("D")).toBe("double");
    expect(descriptorToClassName("V")).toBe("void");
  });
});

describe("enumerateLoadedClassNames()", () => {
  it("enumerates loaded framework, array and primitive classes in Class.getName() format", () => {
    // ensure CRC32 and String[] are loaded
    void Java.use("java.util.zip.CRC32");
    void Java.array("java.lang.String", []);

    const names = new Set(enumerateLoadedClassNames());

    expect(names.size).toBeGreaterThan(500);
    expect(names).toContain("java.lang.String");
    expect(names).toContain("java.util.zip.CRC32");
    expect(names).toContain("[Ljava.lang.String;");
    expect(names).toContain("[B");
    expect(names).toContain("int");
    expect(names).toContain("boolean");
    // no raw `L...;` descriptors leaked through
    expect([...names].filter((name) => name.startsWith("L") && name.endsWith(";"))).toEqual([]);
  });
});
