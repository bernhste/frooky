import Java from "frida-java-bridge";
import { getArtMethodSpec } from "frida-java-bridge/lib/android.js";
import { countCalls, ReplacementCalls, RetiredReplacements } from "./hook/retiredReplacements";
import { sleepMilliseconds } from "../shared/utils";
import { repairAccessFlags, waitForRunningGc } from "./javaBridgeWorkarounds";

const kAccNative = 0x0100;
const kAccPreCompiled = 0x00800000;
const kAccCompileDontBother = 0x02000000;
const kAccIntrinsic = 0x80000000;
const JAVA_MODIFIERS_MASK = 0xffff;

type Mangled = { _m: { hookedMethodId: NativePointer; replacementMethodId: NativePointer } };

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
// kept alive for the whole file: the Interceptor may still touch a function after detach()
const gcHolder = new CModule(
  `
#include <glib.h>
#include <gum/guminterceptor.h>

extern volatile int gc_state;

void
on_enter (GumInvocationContext * ic)
{
  if (gc_state == 0)
  {
    gc_state = 1;
    g_usleep (300000);
    gc_state = 2;
  }
}
`,
  { gc_state: gcState },
);

describe("waitForRunningGc()", () => {
  it("returns once a GC that is copying objects has finished", async () => {
    // called by the concurrent copying collector while it copies; other collectors don't have it
    const processMarkStack = Process.getModuleByName("libart.so").findSymbolByName("_ZN3art2gc9collector17ConcurrentCopying16ProcessMarkStackEv");
    if (processMarkStack === null) return;
    gcState.writeInt(0);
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
      expect(gcState.readInt()).toBe(1);

      expect(waitForRunningGc()).toBe(true);

      expect(gcState.readInt()).toBe(2);
    } finally {
      listener.detach();
    }
  });
});
