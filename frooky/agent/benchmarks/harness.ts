import { FrookyAgent } from "../src/FrookyAgent";
import { BaseEvent } from "../src/shared/event/baseEvent";
import { serializeEvents } from "../src/shared/event/eventSender";
import { PlatformSpec } from "../src/shared/entryPoint";
import { InputFrookyConfig } from "../src/shared/frookyConfig";
import { sleepMilliseconds } from "../src/shared/utils";

export type Calls = "recorded" | "dropped" | "notHooked";

export type BenchmarkCase = {
  name: string;
  calls: Calls;
  // Hooks the target without frooky and returns how to remove the hook.
  attach?: () => () => void;
  // Hooks the target with frooky.
  config?: InputFrookyConfig;
  // Events are serialized and sent to the host, not only counted.
  sendsEvents?: boolean;
  // Prepares `count` calls of the target from native code. They run on another thread than Frida's JS thread.
  prepareCalls: PrepareCalls;
  runOnThread: RunOnThread;
  // For several threads at once, runOnNewThread() by default.
  runOnOwnThread?: RunOnThread;
  unavailable?: string;
};

export type StressCase = {
  name: string;
  config: InputFrookyConfig;
  prepareCalls: PrepareCalls;
  runOnOwnThread?: RunOnThread;
  // Events of one prepared call, 0 if the hooks drop it.
  eventsPerCall: number;
  // Tells the events of the prepared calls from those of the app, for functions that the app calls too.
  ownEvent?: RegExp;
  // Removes the hooks and installs them again while the threads call the target.
  reloads?: boolean;
  // Every call runs on a thread of its own, which ends after it.
  shortThreads?: boolean;
  // Runs again and again on a thread of its own during the calls, and returns whether it did its work.
  meanwhile?: () => boolean;
  // Hooks of a library that `meanwhile` loads wait for it.
  hooksMayWait?: boolean;
};

export type PrepareCalls = (count: number) => { call: () => void; dispose?: () => void };
export type RunOnThread = <T>(fn: () => T) => Promise<T>;

type Duration = { wallNs: number; cpuNs: number };
type Round = Duration & { firstCallNs: number };

export type CaseResult = {
  name: string;
  calls: Calls;
  count?: number;
  wallNs?: number[];
  cpuNs?: number[];
  firstCallNs?: number[];
  recorded?: number;
  dropped?: number;
  error?: string;
};

const IS_DARWIN = Process.platform === "darwin";
export const CLOCK_MONOTONIC = IS_DARWIN ? 6 : 1;
const CLOCK_THREAD_CPUTIME_ID = IS_DARWIN ? 16 : 3;
const clockGettime = new NativeFunction(Module.getGlobalExportByName("clock_gettime"), "int", ["int", "pointer"]);
const pthreadCreate = new NativeFunction(Module.getGlobalExportByName("pthread_create"), "int", ["pointer", "pointer", "pointer", "pointer"]);
const pthreadDetach = new NativeFunction(Module.getGlobalExportByName("pthread_detach"), "int", ["pointer"]);

const QOS_CLASS_USER_INTERACTIVE = 0x21;
const setThreadQos = IS_DARWIN
  ? new NativeFunction(Module.getGlobalExportByName("pthread_set_qos_class_self_np"), "int", ["uint", "int"])
  : undefined;

export function readClock(clock: number): number {
  const time = Memory.alloc(16);
  clockGettime(clock, time);
  return time.readS64().toNumber() * 1e9 + time.add(8).readS64().toNumber();
}

function measure(callTarget: () => void): Duration {
  const cpuStart = readClock(CLOCK_THREAD_CPUTIME_ID);
  const start = readClock(CLOCK_MONOTONIC);
  callTarget();
  const end = readClock(CLOCK_MONOTONIC);
  return { wallNs: end - start, cpuNs: readClock(CLOCK_THREAD_CPUTIME_ID) - cpuStart };
}

const retained = new Set<NativePointer>();

// Frida's JS thread stays free to send events, as it is while an app calls hooked functions.
export function runOnNewThread<T>(fn: () => T): Promise<T> {
  return new Promise((resolve, reject) => {
    const main = new NativeCallback(
      () => {
        try {
          // The priority of the main thread, so that the calls run on a performance core.
          setThreadQos?.(QOS_CLASS_USER_INTERACTIVE, 0);
          const result = fn();
          setTimeout(() => resolve(result), 0);
        } catch (e) {
          setTimeout(() => reject(e), 0);
        }
        // The thread still returns through the callback.
        setTimeout(() => retained.delete(main), 1000);
        return NULL;
      },
      "pointer",
      ["pointer"],
    );
    retained.add(main);
    const thread = Memory.alloc(Process.pointerSize);
    const error = pthreadCreate(thread, NULL, main, NULL);
    if (error !== 0) reject(new Error(`pthread_create failed with ${error}`));
    else pthreadDetach(thread.readPointer());
  });
}

const CONFIG_ID = "benchmark";
// Below MAX_EVENT_QUEUE_SIZE, so no event is dropped.
const MAX_RECORDED_CALLS = 8000;
const MAX_CALLS = 1_000_000;
const CALIBRATION_NS = 2e6;
// The first calls on a thread can cost milliseconds, e.g. to walk its stack for the first time.
const WARM_UP_CALLS = 50;

type Options = { rounds: number; roundMs: number };

type LoadOptions = { threads: number; durationMs: number; callsPerSecond?: number };
export type LoadResult = { name: string; calls: number; seconds: number; dropped: number; filtered: number; waitNs: number[] };

export type StressResult = {
  name: string;
  calls: number;
  eventsPerCall: number;
  recorded: number;
  dropped: number;
  longestWaitNs: number;
  reloads?: number;
  meanwhile?: number;
  callsAfterwards: number;
  recordedAfterwards: number;
};

// One case per hook kind.
const CASES_OF_ALL_KINDS = [
  "native: hook with an int, nativeStackTrace",
  "java: hook, javaStackTrace",
  "objc: hook with an int",
  "swift: hook with an Int",
];
const HOOKED_MS = 50;
const UNHOOKED_MS = 10;
const CALLS_AFTERWARDS = 100;
// A slow device may still send events. Waiting ends as soon as all have arrived.
const STRESS_EVENTS_TIMEOUT_MS = 10_000;

const CALLS_AT_ONCE = 20;
const PACE_NS = 10e6;
const CALM_PAUSE_US = 5000;
const usleep = new NativeFunction(Module.getGlobalExportByName("usleep"), "int", ["uint"]);
// Keeps the JavaScript lock, so that measuring a wait for the lock doesn't add another one.
const clockGettimeWithLock = new NativeFunction(Module.getGlobalExportByName("clock_gettime"), "int", ["int", "pointer"], {
  scheduling: "exclusive",
});

function clockReader(): () => number {
  const time = Memory.alloc(16);
  return () => {
    clockGettimeWithLock(CLOCK_MONOTONIC, time);
    return time.readS64().toNumber() * 1e9 + time.add(8).readS64().toNumber();
  };
}

export function createBenchmarkExports(
  spec: PlatformSpec,
  createCases: () => BenchmarkCase[],
  createStressCases: () => StressCase[] = () => [],
): RpcExports {
  let cases: BenchmarkCase[] | undefined;
  let agent: FrookyAgent | undefined;
  let recorded = 0;
  let sendsEvents = false;
  let onEventText: ((ndjson: string) => void) | undefined;
  let stressCases: StressCase[] | undefined;
  let keepsCalling = false;
  let callers: Promise<{ calls: number; longestWaitNs: number }>[] = [];
  const allCases = () => (cases ??= createCases());
  const allStressCases = (): StressCase[] =>
    (stressCases ??= [
      ...allCases()
        .filter(({ name }) => CASES_OF_ALL_KINDS.includes(name))
        .flatMap(({ name, config, prepareCalls, runOnOwnThread }) => {
          const stressCase = { config: config!, prepareCalls, runOnOwnThread, eventsPerCall: 1 };
          return [
            { ...stressCase, name: `${name}, hooks reloaded`, reloads: true },
            { ...stressCase, name: `${name}, a new thread for every call`, shortThreads: true },
          ];
        }),
      ...createStressCases(),
    ]);

  const frookyAgent = (): FrookyAgent =>
    (agent ??= new FrookyAgent({
      platform: spec.platform,
      hookKinds: spec.hookKinds(),
      stackTrace: spec.stackTrace,
      readiness: spec.readiness(),
      logLevel: "warn",
      sendEvents: (events: BaseEvent[]) => {
        recorded += events.length;
        if (!sendsEvents) return;
        const ndjson = serializeEvents(events);
        onEventText?.(ndjson);
        send(ndjson);
      },
    }));

  async function hook({ attach, config }: Pick<BenchmarkCase, "attach" | "config">, mayWait = false): Promise<() => Promise<void>> {
    if (config) {
      await frookyAgent().targetReady;
      await frookyAgent().loadFrookyConfig(config, CONFIG_ID);
      const states = frookyAgent()
        .hookStatistics()
        .map(({ state }) => state);
      if (states.length === 0 || states.some((state) => state !== "installed" && !(mayWait && state === "waiting")))
        throw new Error(`not hooked: ${states.join(", ") || "no hook"}`);
      return async () => frookyAgent().loadFrookyConfig({ hookCollections: [] }, CONFIG_ID);
    }
    const remove = attach?.();
    Interceptor.flush();
    return async () => {
      remove?.();
      Interceptor.flush();
    };
  }

  const filteredCalls = () => (agent?.hookStatistics() ?? []).reduce((sum, { filtered }) => sum + filtered, 0);

  async function settled(read: () => number, expected: number, timeoutMs = 2000): Promise<number> {
    for (let waited = 0; read() < expected && waited < timeoutMs; waited += 20) await sleepMilliseconds(20);
    return read();
  }

  async function runRound({ prepareCalls, runOnThread }: BenchmarkCase, count: number): Promise<Round> {
    const [first, warmUp, measured] = [1, WARM_UP_CALLS, count].map(prepareCalls);
    try {
      return await runOnThread(() => {
        const { wallNs: firstCallNs } = measure(first.call);
        warmUp.call();
        return { ...measure(measured.call), firstCallNs };
      });
    } finally {
      for (const calls of [first, warmUp, measured]) calls.dispose?.();
    }
  }

  async function callsPerRound(benchmarkCase: BenchmarkCase, roundMs: number): Promise<number> {
    const limit = benchmarkCase.calls === "recorded" ? MAX_RECORDED_CALLS : MAX_CALLS;
    let count = 10;
    for (;;) {
      const { wallNs } = await runRound(benchmarkCase, count);
      if (wallNs >= CALIBRATION_NS || count >= limit) return Math.max(10, Math.min(limit, Math.round((roundMs * 1e6 * count) / wallNs)));
      count = Math.min(limit, count * 4);
    }
  }

  return {
    // As on an iPhone without a jailbreak: frooky checks caller filters in JS and swizzles Objective-C methods.
    disableCModule() {
      (Process as { codeSigningPolicy: CodeSigningPolicy }).codeSigningPolicy = "required";
    },
    environment: () => ({
      platform: spec.platform,
      arch: Process.arch,
      runtime: Script.runtime,
      frida: Frida.version,
      codeSigningPolicy: Process.codeSigningPolicy,
      modules: Process.enumerateModules().length,
    }),
    caseNames: () => allCases().map(({ name }) => name),
    // Calls the target on several threads while one more, like a UI thread, calls it every few milliseconds.
    async load(index: number, { threads, durationMs, callsPerSecond }: LoadOptions): Promise<LoadResult> {
      const { name, config, prepareCalls, runOnOwnThread = runOnNewThread, unavailable } = allCases()[index];
      if (!config || unavailable) throw new Error(unavailable ?? "no hook");
      sendsEvents = true;
      const unhook = await hook(allCases()[index]);
      const { eventSender } = agent as unknown as { eventSender: { droppedCount: number; size: number } };
      const callsAtOnce = callsPerSecond === undefined ? CALLS_AT_ONCE : Math.ceil((callsPerSecond * PACE_NS) / 1e9 / threads);
      const busyCalls = Array.from({ length: threads }, () => prepareCalls(callsAtOnce));
      const calmCall = prepareCalls(1);
      try {
        await runOnOwnThread(() => [...busyCalls, calmCall].forEach(({ call }) => call()));
        await sleepMilliseconds(300);
        const droppedBefore = eventSender.droppedCount;
        const filteredBefore = filteredCalls();
        const start = clockReader()();
        const deadline = start + durationMs * 1e6;

        const busy = busyCalls.map(({ call }) =>
          runOnOwnThread(() => {
            const now = clockReader();
            let calls = 0;
            for (let next = start; now() < deadline;) {
              call();
              calls += callsAtOnce;
              if (callsPerSecond === undefined) continue;
              next += PACE_NS;
              const pause = Math.floor((next - now()) / 1000);
              if (pause > 0) usleep(pause);
            }
            return { calls, end: now() };
          }),
        );
        const calm = runOnOwnThread(() => {
          const now = clockReader();
          const waits: number[] = [];
          while (now() < deadline) {
            // From the pause on, as its return already waits for the JavaScript lock like a hooked call does.
            const paused = now();
            usleep(CALM_PAUSE_US);
            calmCall.call();
            waits.push(Math.max(0, now() - paused - CALM_PAUSE_US * 1000));
          }
          return waits;
        });
        const results = await Promise.all(busy);
        const waitNs = await calm;
        await settled(() => -eventSender.size, 0);
        return {
          name,
          calls: results.reduce((sum, { calls }) => sum + calls, 0) + waitNs.length,
          seconds: (Math.max(...results.map(({ end }) => end)) - start) / 1e9,
          dropped: eventSender.droppedCount - droppedBefore,
          filtered: filteredCalls() - filteredBefore,
          waitNs: waitNs.sort((a, b) => a - b),
        };
      } finally {
        await unhook();
        for (const calls of [...busyCalls, calmCall]) calls.dispose?.();
      }
    },
    stressCaseNames: () => allStressCases().map(({ name }) => name),
    // Checks that the app survives and no event is lost, also where frooky or Frida calls the hooked functions itself.
    async stress(index: number, { threads, durationMs }: LoadOptions): Promise<StressResult> {
      const stressCase = allStressCases()[index];
      const { name, config, prepareCalls, runOnOwnThread = runOnNewThread, eventsPerCall, ownEvent, reloads, shortThreads } = stressCase;
      const { meanwhile, hooksMayWait } = stressCase;
      let recordedOwn = 0;
      sendsEvents = true;
      onEventText = (ndjson) => {
        for (const line of ndjson.split("\n")) if (line && (!ownEvent || ownEvent.test(line))) recordedOwn++;
      };
      const callsAtOnce = shortThreads ? 1 : CALLS_AT_ONCE;
      const busyCalls = Array.from({ length: threads }, () => prepareCalls(callsAtOnce));
      const calmCall = prepareCalls(1);
      const callsAfterwards = prepareCalls(CALLS_AFTERWARDS);
      let unhook = await hook({ config }, hooksMayWait);
      try {
        const { eventSender } = agent as unknown as { eventSender: { droppedCount: number; size: number } };
        const droppedBefore = eventSender.droppedCount;
        const dropped = () => eventSender.droppedCount - droppedBefore;
        const deadline = clockReader()() + durationMs * 1e6;

        const busy = busyCalls.map(async ({ call }) => {
          if (shortThreads) {
            let calls = 0;
            for (const now = clockReader(); now() < deadline; calls++) await runOnOwnThread(call);
            return calls;
          }
          return runOnOwnThread(() => {
            const now = clockReader();
            let calls = 0;
            for (; now() < deadline; calls += callsAtOnce) call();
            return calls;
          });
        });
        const meanwhileCount =
          meanwhile &&
          runOnOwnThread(() => {
            let count = 0;
            for (const now = clockReader(); now() < deadline; usleep(CALM_PAUSE_US)) if (meanwhile()) count++;
            return count;
          });
        const calm = runOnOwnThread(() => {
          const now = clockReader();
          let calls = 0;
          let longestWaitNs = 0;
          for (; now() < deadline; calls++) {
            const paused = now();
            usleep(CALM_PAUSE_US);
            calmCall.call();
            longestWaitNs = Math.max(longestWaitNs, now() - paused - CALM_PAUSE_US * 1000);
          }
          return { calls, longestWaitNs };
        });

        let reloadCount = 0;
        for (const now = clockReader(); reloads && now() < deadline; reloadCount++) {
          await sleepMilliseconds(HOOKED_MS);
          await unhook();
          // Frees what the removed hooks no longer keep alive, while threads may still run through them.
          gc!();
          await sleepMilliseconds(UNHOOKED_MS);
          unhook = await hook({ config });
        }

        const { calls: calmCalls, longestWaitNs } = await calm;
        const calls = (await Promise.all(busy)).reduce((sum, count) => sum + count, calmCalls);
        await settled(() => -eventSender.size, 0);
        if (!reloads) await settled(() => recordedOwn + dropped(), calls * eventsPerCall, STRESS_EVENTS_TIMEOUT_MS);
        const result = { name, calls, eventsPerCall, recorded: recordedOwn, dropped: dropped(), longestWaitNs };

        await runOnOwnThread(() => callsAfterwards.call());
        await settled(() => recordedOwn - result.recorded, CALLS_AFTERWARDS * eventsPerCall, STRESS_EVENTS_TIMEOUT_MS);
        return {
          ...result,
          ...(reloads ? { reloads: reloadCount } : {}),
          ...(meanwhileCount ? { meanwhile: await meanwhileCount } : {}),
          callsAfterwards: CALLS_AFTERWARDS,
          recordedAfterwards: recordedOwn - result.recorded,
        };
      } finally {
        await unhook();
        onEventText = undefined;
        for (const calls of [...busyCalls, calmCall, callsAfterwards]) calls.dispose?.();
      }
    },
    // Hooks the target in a script that is unloaded while the threads of another one call it (startCalls()).
    async hookForUnload(index: number): Promise<void> {
      sendsEvents = true;
      await hook(allStressCases()[index]);
    },
    prepareDetach: () => agent?.prepareDetach(),
    startCalls(index: number, threads: number): void {
      const { prepareCalls, runOnOwnThread = runOnNewThread } = allStressCases()[index];
      keepsCalling = true;
      callers = Array.from({ length: threads }, () => {
        const { call } = prepareCalls(CALLS_AT_ONCE);
        return runOnOwnThread(() => {
          const now = clockReader();
          let calls = 0;
          let longestWaitNs = 0;
          for (; keepsCalling; calls += CALLS_AT_ONCE) {
            const start = now();
            call();
            longestWaitNs = Math.max(longestWaitNs, now() - start);
            // Lets stopCalls() run.
            usleep(100);
          }
          return { calls, longestWaitNs };
        });
      });
    },
    async stopCalls(): Promise<{ calls: number; longestWaitNs: number }> {
      keepsCalling = false;
      const results = await Promise.all(callers);
      return {
        calls: results.reduce((sum, { calls }) => sum + calls, 0),
        longestWaitNs: Math.max(...results.map(({ longestWaitNs }) => longestWaitNs)),
      };
    },
    async run(index: number, { rounds, roundMs }: Options): Promise<CaseResult> {
      const benchmarkCase = allCases()[index];
      const { name, calls, config, unavailable } = benchmarkCase;
      if (unavailable) return { name, calls, error: unavailable };
      sendsEvents = benchmarkCase.sendsEvents ?? false;
      const unhook = await hook(benchmarkCase);
      try {
        const count = await callsPerRound(benchmarkCase, roundMs);
        await sleepMilliseconds(150);
        const filteredBefore = config ? filteredCalls() : 0;
        recorded = 0;
        const measured: Round[] = [];
        const callsOfRound = 1 + WARM_UP_CALLS + count;
        for (let round = 0; round < rounds; round++) {
          measured.push(await runRound(benchmarkCase, count));
          if (config && calls === "recorded") await settled(() => recorded, callsOfRound * (round + 1));
        }
        const result: CaseResult = {
          name,
          calls,
          count: callsOfRound * rounds,
          wallNs: measured.map(({ wallNs }) => wallNs / count),
          cpuNs: measured.map(({ cpuNs }) => cpuNs / count),
          firstCallNs: measured.map(({ firstCallNs }) => firstCallNs),
        };
        if (config) Object.assign(result, { recorded, dropped: filteredCalls() - filteredBefore });
        return result;
      } finally {
        await unhook();
      }
    },
  };
}
