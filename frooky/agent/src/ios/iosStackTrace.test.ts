import { DEFAULT_HOOK_SETTINGS } from "../shared/defaultValues";
import { HookSettings } from "../shared/frookySettings";
import { HookStackTrace } from "../shared/platformStackTrace";
import { sleepMilliseconds } from "../shared/utils";
import { IosStackTrace } from "./iosStackTrace";

// kept alive for the whole file: the Interceptor may still touch a function after detach()
const cm = new CModule("int identity (int n) { return n; }");

const tracing: HookSettings = { ...DEFAULT_HOOK_SETTINGS, nativeStackTrace: true, maxStackFrames: 3 };

// the stack traces IosStackTrace builds in one hook on identity(), called from this agent: in a safe call, and as if it
// were in each unsafe context that leaves the native frames of an iOS app intact
async function stackTracesInHook(settings: HookSettings): Promise<HookStackTrace[]> {
  let stackTraces: HookStackTrace[] | undefined;
  const listener = Interceptor.attach(cm.identity, {
    onEnter() {
      const ctx = this.context;
      stackTraces ??= [undefined, "before-ready" as const, "linker-busy" as const].map((unsafeContext) =>
        IosStackTrace.build(settings, { ctx, unsafeContext, filterCallers: false }),
      );
    },
  });
  try {
    const identity = new NativeFunction(cm.identity, "int", ["int"]);
    // Interceptor changes are only committed once no thread runs a JS callback, so call until the hook fires
    for (let i = 0; i < 100 && stackTraces === undefined; i++) {
      identity(i);
      if (stackTraces === undefined) await sleepMilliseconds(10);
    }
  } finally {
    listener.detach();
  }
  expect(stackTraces).toBeDefined();
  return stackTraces!;
}

describe("IosStackTrace", () => {
  // one hook for the whole file: attaching to the same function again after a detach can take a long time to be committed.
  // iOS has no linker lock a stack walk waits for, and no Java frames that wait for targetReady.
  it("builds native frames only, at most maxStackFrames, formatted as 'symbol (module:address)', also before-ready and linker-busy", async () => {
    const [stackTrace, ...unsafe] = await stackTracesInHook(tracing);

    expect(stackTrace.javaStackTrace).toEqual([]);
    expect(stackTrace.nativeStackTrace.length).toBeGreaterThan(0);
    expect(stackTrace.nativeStackTrace.length <= 3).toBe(true);
    for (const frame of stackTrace.nativeStackTrace) expect(/ \(.*:0x[0-9a-f]+\)$/.test(frame)).toBeTruthy();
    expect(stackTrace.skipped).toBeUndefined();
    expect(unsafe).toEqual([stackTrace, stackTrace]);
  });

  it("builds no frames without nativeStackTrace, a context or a frame limit", () => {
    const ctx = {} as CpuContext;
    const empty = { javaStackTrace: [], nativeStackTrace: [] };

    expect(IosStackTrace.build({ ...tracing, nativeStackTrace: false }, { ctx, filterCallers: false })).toEqual(empty);
    expect(IosStackTrace.build(tracing, { filterCallers: false })).toEqual(empty);
    expect(IosStackTrace.build({ ...tracing, maxStackFrames: 0 }, { ctx, filterCallers: false })).toEqual(empty);
  });

  it("skips the frames on a signal stack or with little stack left, which symbolizing could overflow", () => {
    const ctx = {} as CpuContext;

    for (const unsafeContext of ["signal-stack", "low-stack"] as const) {
      expect(IosStackTrace.build(tracing, { ctx, unsafeContext, filterCallers: false })).toEqual({
        javaStackTrace: [],
        nativeStackTrace: [],
        skipped: unsafeContext,
      });
    }
  });
});
