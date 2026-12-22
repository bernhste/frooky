import Java from "frida-java-bridge";
import { nativeStackFrames } from "../gum/nativeStackTrace";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../shared/defaultValues";
import type { CallerFilter, HookSettings } from "../shared/frookySettings";
import { normalizeJavaHook } from "../shared/inputParsing/inputJavaHookCollection";
import { enterHookCode, leaveHookCode } from "../shared/hook/hookCodeGuard";
import type { UnsafeContext } from "../shared/platformStackTrace";
import { FilterMismatchError } from "../shared/utils";
import { untilHooked, waitUntil } from "../shared/testSupport";
import { AndroidStackTrace, areStacksRead, currentStackNumber, formatJavaFrames, formatStackTraceElement, readJavaStack } from "./androidStackTrace";

// runs fn on the app's main thread, which always has a java stack (the Looper frames)
function onMainThread<T>(fn: () => T): Promise<T> {
  return new Promise((resolve, reject) => {
    Java.perform(() => {
      Java.scheduleOnMainThread(() => {
        try {
          resolve(fn());
        } catch (e) {
          reject(e);
        }
      });
    });
  });
}

// what fn throws on the main thread, or undefined
function thrownBy(fn: () => unknown): Promise<unknown> {
  return onMainThread(fn).then(
    () => undefined,
    (e) => e,
  );
}

// kept alive for the whole file: the Interceptor may still touch a function after detach()
const cm = new CModule("int identity (int n) { return n; }");

const settings: HookSettings = DEFAULT_HOOK_SETTINGS;

type Variant = { unsafeContext?: UnsafeContext; callerFilter?: CallerFilter };

type HookResult = { built: unknown[]; native: string[]; fuzzy: string[] };

// calls a native function and returns what build() produced (or threw) for each variant, and what
// nativeStackFrames() produced with and without the accurate backtracer, all from inside the same hook call
async function buildInNativeHook(limit: number, variants: Variant[] = [{}]): Promise<HookResult> {
  let result: HookResult | undefined;
  const listener = Interceptor.attach(cm.identity, {
    onEnter() {
      const built = variants.map(({ unsafeContext, callerFilter = null }) => {
        try {
          return AndroidStackTrace.build(
            { ...settings, maxStackFrames: limit, nativeStackTrace: true, javaStackTrace: true, callerFilter },
            { ctx: this.context, unsafeContext, filterCallers: true },
          );
        } catch (e) {
          return e;
        }
      });
      result = { built, native: nativeStackFrames(this.context, limit), fuzzy: nativeStackFrames(this.context, limit, true) };
    },
  });
  try {
    // The hook runs Java code, and ART must get the signals it raises there: Frida's default mode takes them.
    const identity = new NativeFunction(cm.identity, "int", ["int"], { exceptions: "propagate" });
    await untilHooked(
      () => identity(1),
      () => result !== undefined,
    );
  } finally {
    listener.detach();
  }
  return result ?? { built: [], native: [], fuzzy: [] };
}

// one hook for the whole file: attaching to the same function again after a detach can take a long
// time to be committed
describe("AndroidStackTrace.build() of a native hook in an unsafe context", () => {
  it("captures no frames on a small stack, only fuzzy native frames while another thread is in the linker, and no Java frames before the app is ready", async () => {
    await onMainThread(() => AndroidStackTrace.prepare?.());
    const { built, native, fuzzy } = await buildInNativeHook(4, [
      { unsafeContext: "signal-stack" },
      { unsafeContext: "low-stack", callerFilter: { matches: ".*" } },
      { unsafeContext: "linker-busy" },
      { unsafeContext: "before-ready" },
      { unsafeContext: "before-ready", callerFilter: { matches: ".*" } },
    ]);
    const [signalStack, lowStackFiltered, linkerBusy, beforeReady, beforeReadyFiltered] = built;
    expect(signalStack).toEqual({ javaStackTrace: [], nativeStackTrace: [], skipped: "signal-stack" });
    expect(lowStackFiltered).toBeInstanceOf(FilterMismatchError);
    expect(native.length).toBeGreaterThan(0);
    expect(fuzzy.length).toBeGreaterThan(0);
    // the Java walk is initialized by prepare(), so nothing is skipped
    expect(linkerBusy).toEqual({ javaStackTrace: [], nativeStackTrace: fuzzy });
    expect(beforeReady).toEqual({ javaStackTrace: [], nativeStackTrace: native, skipped: "before-ready" });
    expect(beforeReadyFiltered).toBeInstanceOf(FilterMismatchError);
  });
});

describe("AndroidStackTrace.build() of a Java hook in an unsafe context", () => {
  // like a Java hook: on the main thread, without a CPU context
  const buildOnMainThread = (unsafeContext: UnsafeContext, callerFilter: CallerFilter | null = null) =>
    onMainThread(() =>
      AndroidStackTrace.build({ ...settings, javaStackTrace: true, maxStackFrames: 2, callerFilter }, { unsafeContext, filterCallers: true }),
    );

  it("captures the Java frames and checks the callerFilter before the app is ready", async () => {
    const beforeReady = await buildOnMainThread("before-ready");
    expect(beforeReady.javaStackTrace).toHaveLength(2);
    expect(beforeReady.skipped).toBeUndefined();
    expect((await buildOnMainThread("before-ready", { equals: "android.os.Looper.loop" })).javaStackTrace).toHaveLength(2);
  });

  it("captures the Java frames while another thread is in the linker, once the Java walk is initialized", async () => {
    AndroidStackTrace.prepare?.();
    const linkerBusy = await buildOnMainThread("linker-busy");
    expect(linkerBusy.javaStackTrace).toHaveLength(2);
    expect(linkerBusy.skipped).toBeUndefined();
  });
});

describe("AndroidStackTrace.build() with a callerFilter", () => {
  it("matches a nested class written with '$' or '.' in a hook file", async () => {
    const buildWith = (callerFilter: CallerFilter) => {
      const { hookSettings } = normalizeJavaHook("a.Foo", "bar", {
        hookSettings: { ...settings, callerFilter },
        decoderSettings: DEFAULT_BASE_DECODER_SETTINGS,
      });
      return onMainThread(() => AndroidStackTrace.build(hookSettings, { filterCallers: true }));
    };
    const unfiltered = { javaStackTrace: [], nativeStackTrace: [] };

    expect(await buildWith({ contains: "os.RuntimeInit$MethodAndArgsCaller" })).toEqual(unfiltered);
    expect(await buildWith({ startsWith: "com.android.internal.os.RuntimeInit.MethodAndArgsCaller" })).toEqual(unfiltered);
    expect(
      await thrownBy(() => AndroidStackTrace.build({ ...settings, callerFilter: { contains: "RuntimeInit$Other" } }, { filterCallers: true })),
    ).toBeInstanceOf(FilterMismatchError);
  });

  // on the main thread, which runs android.os.Looper.loop further down the stack
  const build = (callerFilter: CallerFilter, filterCallers = true) =>
    onMainThread(() => AndroidStackTrace.build({ ...settings, callerFilter }, { filterCallers }));
  const dropped = async (callerFilter: CallerFilter) =>
    (await thrownBy(() => AndroidStackTrace.build({ ...settings, callerFilter }, { filterCallers: true }))) instanceof FilterMismatchError;

  it("records a call with a matching method anywhere on the Java stack, without capturing frames", async () => {
    expect(await build({ equals: "android.os.Looper.loop" })).toEqual({ javaStackTrace: [], nativeStackTrace: [] });
  });

  it("drops a call without a matching method", async () => {
    expect(await dropped({ contains: "matches.nothing" })).toBe(true);
  });

  it("doesn't match the innermost frame, the hooked method of a Java hook", async () => {
    const frames = await onMainThread(() =>
      AndroidStackTrace.build({ ...settings, javaStackTrace: true, maxStackFrames: 1 }, { filterCallers: false }),
    );
    const innermost = frames.javaStackTrace[0].replace(/ \(.*$/, "");
    expect(await dropped({ equals: innermost })).toBe(true);
  });

  it("drops a call with a matching method anywhere on the Java stack with 'not', and records it without one", async () => {
    expect(await dropped({ not: { equals: "android.os.Looper.loop" } })).toBe(true);
    expect(await build({ not: { contains: "matches.nothing" } })).toEqual({ javaStackTrace: [], nativeStackTrace: [] });
  });

  it("records the same Java frames as without a callerFilter, read after the call has returned", async () => {
    const tracing = { ...settings, javaStackTrace: true, maxStackFrames: 50 };
    const before = currentStackNumber();
    const [filtered, unfiltered] = await onMainThread(() =>
      [{ equals: "android.os.Looper.loop" }, null].map((callerFilter) =>
        AndroidStackTrace.build({ ...tracing, callerFilter }, { filterCallers: true }),
      ),
    );
    expect(currentStackNumber()).toBe(before + 2);
    expect(areStacksRead(before + 1)).toBe(false);

    expect(filtered.javaStackTrace.length).toBeGreaterThan(3);
    expect(filtered.javaStackTrace).toEqual(unfiltered.javaStackTrace);
  });

  it("isn't checked without filterCallers", async () => {
    expect(await build({ contains: "matches.nothing" }, false)).toEqual({ javaStackTrace: [], nativeStackTrace: [] });
  });
});

describe("AndroidStackTrace.build() with Java frames", () => {
  const buildOnMainThread = () =>
    onMainThread(() => AndroidStackTrace.build({ ...settings, javaStackTrace: true, maxStackFrames: 2 }, { filterCallers: false }));

  it("captures formatted Java frames", async () => {
    const built = await buildOnMainThread();
    expect(built.javaStackTrace).toHaveLength(2);
    expect(built.javaStackTrace[0]).toMatch(/^.+\..+ \(.*:-?\d+\)$/);
  });

  it("reads the frames after the call has returned, and then releases the stack", async () => {
    const built = await buildOnMainThread();
    const stackNumber = currentStackNumber();
    expect(areStacksRead(stackNumber)).toBe(false);

    expect(built.javaStackTrace[0]).toMatch(/^.+\..+ \(.*:-?\d+\)$/);

    expect(areStacksRead(stackNumber)).toBe(true);
    expect(built.javaStackTrace).toBe(built.javaStackTrace);
  });

  it("releases the stack of an event that is dropped", async () => {
    await onMainThread(() => {
      AndroidStackTrace.build({ ...settings, javaStackTrace: true, maxStackFrames: 2 }, { filterCallers: false });
    });
    (globalThis as unknown as { gc: () => void }).gc();
    await waitUntil(() => areStacksRead(currentStackNumber()), "the stack to be released");
  });

  it("runs no hooks on the methods that read the frames", async () => {
    const built = await buildOnMainThread();
    const getStackTraceString = Java.use("android.util.Log").getStackTraceString.overload("java.lang.Throwable");
    const jsThreadId = Process.getCurrentThreadId();
    const runsHooks: boolean[] = [];
    getStackTraceString.implementation = function (throwable: Java.Wrapper) {
      if (Process.getCurrentThreadId() === jsThreadId) {
        const tid = enterHookCode();
        runsHooks.push(tid !== undefined);
        if (tid !== undefined) leaveHookCode(tid);
      }
      return getStackTraceString.call(this, throwable);
    };
    try {
      expect(built.javaStackTrace).toHaveLength(2);
    } finally {
      getStackTraceString.implementation = null;
    }
    expect(runsHooks).toEqual([false]);
  });

  it("captures the frames that Throwable.getStackTrace() has", async () => {
    const limit = 100;
    const [frames, elements] = await onMainThread(() => {
      const built = AndroidStackTrace.build({ ...settings, javaStackTrace: true, maxStackFrames: limit }, { filterCallers: false });
      return [built.javaStackTrace, Java.use("java.lang.Throwable").$new().getStackTrace().map(formatStackTraceElement)];
    });
    expect(frames).toEqual(elements);
    expect(frames.some((frame) => frame.startsWith("java.lang.reflect.Method.invoke (") && frame.endsWith(":-2)"))).toBe(true);
  });

  it("reads frames with any name, file and line like their StackTraceElement", async () => {
    const declarations: [className: string, method: string, file: string | null, line: number][] = [
      ["com.example.Outer$Inner", "<init>", "Outer.kt", 12],
      ["a.b", "c", null, 5],
      ["a.b", "native", "B.java", -2],
      ["a.b", "nativeWithoutFile", null, -2],
      ["a.b", "withoutLine", "B.java", -1],
      ["a.b", "withoutAnything", null, -1],
      ["a.b", "c", "", 1],
      ["a.b", "c", "r8 (1):2", 3],
      ["com.example.Ünicode", "größe", "Größe.kt", 1],
    ];
    const [frames, names, expected] = await onMainThread(() => {
      const element = Java.use("java.lang.StackTraceElement");
      const elements = declarations.map((declaration) => element.$new(...declaration));
      const throwable = Java.use("java.lang.Throwable").$new();
      throwable.setStackTrace(Java.array("java.lang.StackTraceElement", elements));
      const stack = readJavaStack(throwable.$h);
      return [formatJavaFrames(stack, 100), stack.frames.map((frame) => frame.slice(0, frame.indexOf("("))), elements.map(formatStackTraceElement)];
    });
    expect(frames).toEqual(expected);
    expect(names).toEqual(declarations.map(([className, method]) => `${className}.${method}`));
  });

  it("caps Java and native stack traces separately in a native hook on a Java thread", async () => {
    await onMainThread(() => AndroidStackTrace.prepare?.());
    // On Android 15 x86_64, system libraries omit .eh_frame/frame pointers so Backtracer.ACCURATE stops after 1 frame
    // (the caller at [rsp]); limit=1 still verifies independent budgets (1 Java + 1 native = 2 frames total).
    const limit = 1;
    const markerPriority = 13;
    let built: HookResult["built"][number];
    const setpriority = Process.getModuleByName("libc.so").getExportByName("setpriority");
    const listener = Interceptor.attach(setpriority, {
      onEnter(args) {
        if (built !== undefined || args[2].toInt32() !== markerPriority) return;
        built = AndroidStackTrace.build(
          { ...settings, maxStackFrames: limit, nativeStackTrace: true, javaStackTrace: true },
          { ctx: this.context, filterCallers: false },
        );
      },
    });
    try {
      await untilHooked(
        () => {
          void onMainThread(() => {
            const ht = Java.use("android.os.HandlerThread").$new("frooky-stack-cap", markerPriority);
            ht.start();
            ht.quit();
            ht.join();
          });
        },
        () => built !== undefined,
      );
    } finally {
      listener.detach();
    }
    const trace = built as { javaStackTrace: string[]; nativeStackTrace: string[] };
    expect(trace.javaStackTrace).toHaveLength(limit);
    expect(trace.nativeStackTrace).toHaveLength(limit);
  });
});
