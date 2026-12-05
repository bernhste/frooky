import Java from "frida-java-bridge";
import { getArtMethodSpec } from "frida-java-bridge/lib/android.js";
import { countCalls, ReplacementCalls, RetiredReplacements } from "./hook/retiredReplacements";
import { sleepMilliseconds } from "../shared/utils";
import {
  descriptorToClassName,
  enumerateLoadedClassNames,
  installJavaHook,
  repairAccessFlags,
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

// unhooks like AndroidHookManager: an app thread can still be inside a hook the test reverts
const retiredReplacements = new RetiredReplacements();

// the access flags of an ArtMethod, at the offset frida-java-bridge uses
function accessFlagsOf(artMethod: NativePointer): number {
  return artMethod.add(getArtMethodSpec(Java.vm).offset.accessFlags).readU32() >>> 0;
}

describe("repairAccessFlags()", () => {
  it("makes a hooked intrinsic and its replacement plain methods the JIT doesn't compile, until it is unhooked", () => {
    // an intrinsic on Android 15 to 17 that the app hardly calls
    const bitCount = Java.use("java.lang.Integer").bitCount.overload("int");
    const flagsBefore = accessFlagsOf(bitCount.handle);
    expect((flagsBefore & kAccIntrinsic) >>> 0).toBe(kAccIntrinsic);
    const replacementCalls: ReplacementCalls = { inFlight: 0, finished: 0 };
    let calls = 0;
    bitCount.implementation = countCalls(replacementCalls, function (value: number): number {
      calls++;
      return bitCount.call(this, value);
    });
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
    expect(accessFlagsOf(bitCount.handle)).toBe(flagsBefore);
  });
});

export {};

// 0: no GC seen, 1: a GC is held inside its copying phase, 2: it went on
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

describe("waitForRunningGc()", () => {
  it("returns once a GC that is copying objects has finished", async () => {
    // called by the concurrent copying collector while it copies; other collectors don't have it
    const processMarkStack = Process.getModuleByName("libart.so").findSymbolByName("_ZN3art2gc9collector17ConcurrentCopying16ProcessMarkStackEv");
    if (processMarkStack === null) return;
    gcState.writeInt(0);
    gcGo.writeInt(0);
    const listener = Interceptor.attach(processMarkStack, { onEnter: gcHolder.on_enter } as unknown as InvocationListenerCallbacks);
    try {
      // SIGUSR1 makes ART's signal catcher thread collect garbage. The listener is only committed once no thread runs
      // a JS callback, so until a GC runs into it.
      const kill = new NativeFunction(Process.getModuleByName("libc.so").getExportByName("kill"), "int", ["int", "int"]);
      const SIGUSR1 = 10;
      for (let attempt = 0; attempt < 10 && gcState.readInt() === 0; attempt++) {
        kill(Process.id, SIGUSR1);
        for (let i = 0; i < 50 && gcState.readInt() === 0; i++) await sleepMilliseconds(10);
      }
      // a device whose GC doesn't copy with this collector never gets here
      if (gcState.readInt() === 0) return;
      // held until gcGo
      expect(gcState.readInt()).toBe(1);

      gcGo.writeInt(1);
      expect(waitForRunningGc()).toBe(true);

      expect(gcState.readInt()).toBe(2);
    } finally {
      gcGo.writeInt(1);
      listener.detach();
    }
    // a GC that never runs into ProcessMarkStack takes all attempts, over 5 s
  }, 15_000);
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

    // Group native StrictMath(double)->double methods by their AOT quickCode address (deduplicated art_jni_trampoline)
    const byQuickCode = new Map<string, { name: string; method: Java.Method; quickCode: NativePointer }[]>();
    for (const name of ["sin", "cos", "tan", "exp", "log", "sqrt", "cbrt", "sinh", "cosh", "tanh"]) {
      const method = StrictMath[name].overload("double") as Java.Method;
      if (!method.handle.and(1).isNull()) continue;
      const quickCode = method.handle.add(quickCodeOffset).readPointer();
      if (isInLibart(quickCode)) continue;
      const key = quickCode.toString();
      byQuickCode.set(key, [...(byQuickCode.get(key) ?? []), { name, method, quickCode }]);
    }
    const group = [...byQuickCode.values()].find((entries) => entries.length >= 3);
    expect(group).toBeDefined();
    if (!group) return;

    const [first, second, unhooked] = group;
    const quickCode = first.quickCode;
    const originalBytes = readBytesHex(quickCode, 24);
    const firstCalls: ReplacementCalls = { inFlight: 0, finished: 0 };
    const secondCalls: ReplacementCalls = { inFlight: 0, finished: 0 };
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
      expect((first.method.implementation as unknown as Mangled)._m.interceptor).not.toBeNull();
      expect(patchedAfterFirst).not.toBe(originalBytes);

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
    expect(names.has("java.lang.String")).toBe(true);
    expect(names.has("java.util.zip.CRC32")).toBe(true);
    expect(names.has("[Ljava.lang.String;")).toBe(true);
    expect(names.has("[B")).toBe(true);
    expect(names.has("int")).toBe(true);
    expect(names.has("boolean")).toBe(true);
    // no raw `L...;` descriptors leaked through
    expect([...names].some((name) => name.startsWith("L") && name.endsWith(";"))).toBe(false);
  });
});
