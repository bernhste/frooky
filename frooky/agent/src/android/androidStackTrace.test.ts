import Java from "frida-java-bridge";
import { nativeStackFrames } from "../gum/nativeStackTrace";
import { DEFAULT_HOOK_SETTINGS } from "../shared/defaultValues";
import { HookSettings } from "../shared/frookySettings";
import { UnsafeContext } from "../shared/platformStackTrace";
import { FilterMismatchError } from "../shared/utils";
import { untilHooked } from "../shared/testSupport";
import { AndroidStackTrace } from "./androidStackTrace";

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

type Variant = { unsafeContext?: UnsafeContext; callerFilter?: string[] };

type HookResult = { built: unknown[]; native: string[]; fuzzy: string[] };

// calls a native function and returns what build() produced (or threw) for each variant, and what
// nativeStackFrames() produced with and without the accurate backtracer, all from inside the same hook call
async function buildInNativeHook(limit: number, variants: Variant[] = [{}]): Promise<HookResult> {
  let result: HookResult | undefined;
  const listener = Interceptor.attach(cm.identity, {
    onEnter() {
      const built = variants.map(({ unsafeContext, callerFilter = [] }) => {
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
    const identity = new NativeFunction(cm.identity, "int", ["int"]);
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
    AndroidStackTrace.prepare?.();
    const { built, native, fuzzy } = await buildInNativeHook(4, [
      { unsafeContext: "signal-stack" },
      { unsafeContext: "low-stack", callerFilter: [".*"] },
      { unsafeContext: "linker-busy" },
      { unsafeContext: "before-ready" },
      { unsafeContext: "before-ready", callerFilter: [".*"] },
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
  const buildOnMainThread = (unsafeContext: UnsafeContext, callerFilter: string[] = []) =>
    onMainThread(() =>
      AndroidStackTrace.build({ ...settings, javaStackTrace: true, maxStackFrames: 2, callerFilter }, { unsafeContext, filterCallers: true }),
    );

  it("captures the Java frames and checks the callerFilter before the app is ready", async () => {
    const beforeReady = await buildOnMainThread("before-ready");
    expect(beforeReady.javaStackTrace).toHaveLength(2);
    expect(beforeReady.skipped).toBeUndefined();
    expect((await buildOnMainThread("before-ready", ["^android\\.os\\.Looper\\.loop$"])).javaStackTrace).toHaveLength(2);
  });

  it("captures the Java frames while another thread is in the linker, once the Java walk is initialized", async () => {
    AndroidStackTrace.prepare?.();
    const linkerBusy = await buildOnMainThread("linker-busy");
    expect(linkerBusy.javaStackTrace).toHaveLength(2);
    expect(linkerBusy.skipped).toBeUndefined();
  });
});

describe("AndroidStackTrace.build() with a callerFilter", () => {
  // on the main thread, which runs android.os.Looper.loop further down the stack
  const build = (callerFilter: string[], filterCallers = true) =>
    onMainThread(() => AndroidStackTrace.build({ ...settings, callerFilter }, { filterCallers }));
  const dropped = async (callerFilter: string[]) =>
    (await thrownBy(() => AndroidStackTrace.build({ ...settings, callerFilter }, { filterCallers: true }))) instanceof FilterMismatchError;

  it("records a call with a matching method anywhere on the Java stack, without capturing frames", async () => {
    expect(await build(["^android\\.os\\.Looper\\.loop$"])).toEqual({ javaStackTrace: [], nativeStackTrace: [] });
  });

  it("drops a call without a matching method", async () => {
    expect(await dropped(["^this\\.matches\\.nothing$"])).toBe(true);
  });

  it("doesn't match the innermost frame, the hooked method of a Java hook", async () => {
    const frames = await onMainThread(() =>
      AndroidStackTrace.build({ ...settings, javaStackTrace: true, maxStackFrames: 1 }, { filterCallers: false }),
    );
    const innermost = frames.javaStackTrace[0].replace(/ \(.*$/, "").replace(/[.$]/g, "\\$&");
    expect(await dropped([`^${innermost}$`])).toBe(true);
  });

  it("isn't checked without filterCallers", async () => {
    expect(await build(["^this\\.matches\\.nothing$"], false)).toEqual({ javaStackTrace: [], nativeStackTrace: [] });
  });
});

export {};

describe("AndroidStackTrace.build() with Java frames", () => {
  const buildOnMainThread = () =>
    onMainThread(() => AndroidStackTrace.build({ ...settings, javaStackTrace: true, maxStackFrames: 2 }, { filterCallers: false }));

  it("captures formatted Java frames", async () => {
    const built = await buildOnMainThread();
    expect(built.javaStackTrace).toHaveLength(2);
    expect(built.javaStackTrace[0]).toMatch(/^.+\..+ \(.*:-?\d+\)$/);
  });

  it("caps Java and native stack traces separately in a native hook on a Java thread", async () => {
    AndroidStackTrace.prepare?.();
    const limit = 2;
    const markerPath = "/dev/frooky-stack-cap";
    let built: HookResult["built"][number];
    // SQLiteDatabase.openDatabase() traverses several Java frames and several libsqlite.so frames before
    // libc open(), giving both accurate (x86_64) and fuzzy (arm64) backtracers more than `limit` frames.
    const open = Process.getModuleByName("libc.so").getExportByName("open");
    const listener = Interceptor.attach(open, {
      onEnter(args) {
        if (args[0].readUtf8String() !== markerPath) return;
        built = AndroidStackTrace.build(
          { ...settings, maxStackFrames: limit, nativeStackTrace: true, javaStackTrace: true },
          { ctx: this.context, filterCallers: false },
        );
      },
    });
    try {
      await untilHooked(
        () =>
          Java.performNow(() => {
            try {
              Java.use("android.database.sqlite.SQLiteDatabase").openDatabase(markerPath, null, 1);
            } catch (_) {}
          }),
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
