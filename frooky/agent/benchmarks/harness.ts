import { FrookyAgent } from "../src/FrookyAgent";
import type { BaseEvent } from "../src/shared/event/baseEvent";
import { serializeEvents } from "../src/shared/event/eventSender";
import type { PlatformSpec } from "../src/shared/entryPoint";
import type { InputFrookyConfig } from "../src/shared/frookyConfig";
import { HookManager } from "../src/shared/hook/hookManager";
import type { InputSettings } from "../src/shared/inputParsing/inputSettings";
import { sleepMilliseconds } from "../src/shared/utils";
import { CLOCK_MONOTONIC, clockReader } from "./clock";

export type Calls = "recorded" | "dropped" | "notHooked";

export type BenchmarkCase = {
  name: string;
  calls: Calls;
  // Hooks the target without frooky and returns how to remove the hook.
  attach?: () => () => void;
  // Hooks the target with frooky.
  config?: InputFrookyConfig;
  // Prepares `count` calls of the target from native code. They run on another thread than Frida's JS thread.
  prepareCalls: PrepareCalls;
  runOnThread: RunOnThread;
  // For several threads at once, runOnNewThread() by default.
  runOnOwnThread?: RunOnThread;
  unavailable?: string;
  // Also measures 1, 10 and 100 calls on a new thread.
  measuresSeries?: boolean;
  // Decodes a value without a hook, for a type that no function of the target app takes: passes `measure` what decodes it.
  decodeAlone?: (measure: (decode: () => unknown) => number[]) => number[];
  // The calls come from JavaScript, so the time of a whole call says nothing about the hook.
  onlyParts?: boolean;
  onlyWholeCalls?: boolean;
  // All by default.
  decodes?: DecodedValues;
};

// The parameters by their index.
export type DecodedValues = { params: number[]; returns: boolean };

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

// Parts of the work for one call.
type Parts = { decodingNs?: number[]; stackTraceNs?: number[] };

export type CaseResult = Parts & {
  name: string;
  calls: Calls;
  count?: number;
  wallNs?: number[];
  cpuNs?: number[];
  firstCallNs?: number[];
  // By the number of calls.
  seriesNs?: Record<string, number[]>;
  // Of the stack trace of the last event.
  frames?: number;
  recorded?: number;
  dropped?: number;
  error?: string;
};

const IS_DARWIN = Process.platform === "darwin";
const CLOCK_THREAD_CPUTIME_ID = IS_DARWIN ? 16 : 3;
const clockGettime = new NativeFunction(Module.getGlobalExportByName("clock_gettime"), "int", ["int", "pointer"]);
const pthreadCreate = new NativeFunction(Module.getGlobalExportByName("pthread_create"), "int", ["pointer", "pointer", "pointer", "pointer"]);
const pthreadDetach = new NativeFunction(Module.getGlobalExportByName("pthread_detach"), "int", ["pointer"]);

const QOS_CLASS_USER_INTERACTIVE = 0x21;
const setThreadQos = IS_DARWIN
  ? new NativeFunction(Module.getGlobalExportByName("pthread_set_qos_class_self_np"), "int", ["uint", "int"])
  : undefined;

function kernelRelease(): string {
  const fieldSize = IS_DARWIN ? 256 : 65;
  const names = Memory.alloc(6 * fieldSize);
  new NativeFunction(Module.getGlobalExportByName("uname"), "int", ["pointer"])(names);
  return names.add(2 * fieldSize).readUtf8String()!;
}

function systemVersion(): { version: string; build: string } {
  const text = Memory.alloc(256);
  if (!IS_DARWIN) {
    const getProperty = new NativeFunction(Module.getGlobalExportByName("__system_property_get"), "int", ["pointer", "pointer"]);
    const property = (name: string) => (getProperty(Memory.allocUtf8String(name), text), text.readUtf8String()!);
    return { version: property("ro.build.version.release"), build: property("ro.build.id") };
  }
  // sysctl returns the version of macOS in the Simulator.
  const getenv = new NativeFunction(Module.getGlobalExportByName("getenv"), "pointer", ["pointer"]);
  const simulator = (name: string) => getenv(Memory.allocUtf8String(`SIMULATOR_RUNTIME_${name}`)).readUtf8String()!;
  if (!getenv(Memory.allocUtf8String("SIMULATOR_RUNTIME_VERSION")).isNull())
    return { version: simulator("VERSION"), build: simulator("BUILD_VERSION") };
  const sysctlbyname = new NativeFunction(Module.getGlobalExportByName("sysctlbyname"), "int", [
    "pointer",
    "pointer",
    "pointer",
    "pointer",
    "size_t",
  ]);
  const sysctl = (name: string) => (sysctlbyname(Memory.allocUtf8String(name), text, Memory.alloc(8).writeU64(256), NULL, 0), text.readUtf8String()!);
  return { version: sysctl("kern.osproductversion"), build: sysctl("kern.osversion") };
}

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

// Each step adds a feature to the hook of the step before it. All cases call the same target with the same values.
export type EndToEndStep = { name: string; settings?: InputSettings; declaration?: object; decodes?: DecodedValues };

export function endToEndCases(
  kind: string,
  target: Pick<BenchmarkCase, "prepareCalls" | "runOnThread" | "attach">,
  configOf: (settings: InputSettings, declaration: object) => InputFrookyConfig,
  steps: EndToEndStep[],
): BenchmarkCase[] {
  const { attach, ...calls } = target;
  let settings: InputSettings = {};
  let declaration: object = {};
  let decodes: DecodedValues | undefined;
  const hooked = steps.map((step) => {
    decodes = step.decodes ?? decodes;
    settings = { ...settings, ...step.settings };
    declaration = { ...declaration, ...step.declaration };
    return { name: step.name, calls: "recorded" as const, config: configOf(settings, declaration), decodes };
  });
  return [{ name: "not hooked", calls: "notHooked" as const }, { name: "Frida alone", calls: "notHooked" as const, attach }, ...hooked].map(
    (benchmarkCase) => ({ ...calls, ...benchmarkCase, name: `${kind} end to end: ${benchmarkCase.name}`, onlyWholeCalls: true }),
  );
}

// Only native hooks decode just what they declare. The others decode all values, so the time of one only shows without the others.
async function withDecodersOf<T>({ params, returns }: DecodedValues, installHooks: () => Promise<T>): Promise<T> {
  type ParamDecoders = { argIndex: number }[];
  const manager = HookManager.prototype as unknown as {
    resolveArgDecoders: (...args: unknown[]) => { in: ParamDecoders; out: ParamDecoders };
    resolveRetTypeDecoder: (...args: unknown[]) => unknown;
  };
  const { resolveArgDecoders, resolveRetTypeDecoder } = manager;
  const decoded = (decoders: ParamDecoders) => decoders.filter(({ argIndex }) => params.includes(argIndex));
  manager.resolveArgDecoders = function (...args) {
    const decoders = resolveArgDecoders.apply(this, args);
    return { in: decoded(decoders.in), out: decoded(decoders.out) };
  };
  if (!returns) manager.resolveRetTypeDecoder = () => undefined;
  try {
    return await installHooks();
  } finally {
    Object.assign(manager, { resolveArgDecoders, resolveRetTypeDecoder });
  }
}

// Below the call, so that the stack has more frames than a stack trace reads.
const JS_CALLS_OF_DEEP_STACK = 20;

export function callFromDeepStack(callTarget: () => unknown): PrepareCalls {
  // A call through forEach() has native frames too, while one between two JavaScript functions may have none.
  const nested = (level: number): void => {
    if (level > 0) [level - 1].forEach(nested);
    else callTarget();
  };
  return (count) => ({
    call() {
      for (let i = 0; i < count; i++) nested(JS_CALLS_OF_DEEP_STACK);
    },
  });
}

const CONFIG_ID = "benchmark";
// Below MAX_EVENT_QUEUE_SIZE, so no event is dropped.
const MAX_RECORDED_CALLS = 8000;
const MAX_CALLS = 1_000_000;
const CALIBRATION_NS = 2e6;
// The first calls on a thread can cost milliseconds, e.g. to walk its stack for the first time.
const WARM_UP_CALLS = 50;
// Long enough that reading the clock doesn't count.
const REPETITION_NS_PER_CALL = 5e5;
const MIN_REPETITIONS = 5;
const MAX_REPETITIONS = 500;
const CALL_SERIES = [1, 10, 100];
// A series is short, so a single one says little.
const SERIES_PER_ROUND = 10;

type Options = { rounds: number; roundMs: number };

type LoadOptions = { threads: number; durationMs: number };
export type LoadResult = { name: string; calls: number; dropped: number };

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
const CALM_PAUSE_US = 5000;
const usleep = new NativeFunction(Module.getGlobalExportByName("usleep"), "int", ["uint"]);
export function createBenchmarkExports(
  spec: PlatformSpec,
  createCases: () => BenchmarkCase[],
  createStressCases: () => StressCase[] = () => [],
): RpcExports {
  let cases: BenchmarkCase[] | undefined;
  let agent: FrookyAgent | undefined;
  let recorded = 0;
  let lastEvent: BaseEvent | undefined;
  let sendsEvents = false;
  let onEventText: ((ndjson: string) => void) | undefined;
  let stressCases: StressCase[] | undefined;
  let keepsCalling = false;
  let callers: Promise<{ calls: number; longestWaitNs: number }>[] = [];
  // On an iPhone, a function that was hooked once stays slower without the hook.
  const isHooked = ({ attach, config }: BenchmarkCase) => Number(attach !== undefined || config !== undefined);
  const allCases = () => (cases ??= createCases().sort((a, b) => isHooked(a) - isHooked(b)));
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
        lastEvent = events.at(-1);
        if (!sendsEvents) return;
        const ndjson = serializeEvents(events);
        onEventText?.(ndjson);
        send(ndjson);
      },
    }));

  async function hook(
    { attach, config, decodes }: Pick<BenchmarkCase, "attach" | "config" | "decodes">,
    mayWait = false,
  ): Promise<() => Promise<void>> {
    if (config) {
      await frookyAgent().targetReady;
      const load = () => frookyAgent().loadFrookyConfig(config, CONFIG_ID);
      await (decodes ? withDecodersOf(decodes, load) : load());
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

  function framesOfLastEvent(): { frames?: number } {
    if (!lastEvent) return {};
    const { stackTrace } = JSON.parse(serializeEvents([lastEvent])) as { stackTrace?: Record<string, unknown[]> };
    const frames = (stackTrace?.nativeStackTrace ?? stackTrace?.javaStackTrace)?.length;
    return frames ? { frames } : {};
  }

  function checkDecodedValues({ params, returns }: DecodedValues): void {
    if (!lastEvent) throw new Error("no event");
    const { argsIn = [], returnValue } = JSON.parse(serializeEvents([lastEvent])) as { argsIn?: unknown[]; returnValue?: unknown };
    if (argsIn.length !== params.length || (returnValue !== undefined) !== returns)
      throw new Error(`the event has ${argsIn.length} arguments and ${returnValue === undefined ? "no" : "a"} return value`);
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

  // Repeats a part of frooky's work while a hooked call runs, because only there it has the thread, the registers and the cached JNI
  // environment that it has in a hook.
  async function measureParts({ prepareCalls, runOnThread }: BenchmarkCase, { rounds, roundMs }: Options): Promise<Parts> {
    type Method = (this: unknown, ...args: any[]) => unknown;
    const manager = HookManager.prototype as unknown as { decodeArgs: Method; decodeValue: Method };
    const stackTrace = spec.stackTrace as unknown as { build: Method };
    const { decodeArgs, decodeValue } = manager;
    const { build } = stackTrace;
    const now = clockReader();
    let repetitions = MIN_REPETITIONS;
    const ns = { decodingNs: 0, stackTraceNs: 0 };
    let inArguments = false;
    const timed = (part: keyof typeof ns, run: () => unknown): unknown => {
      const result = run();
      const start = now();
      for (let i = 0; i < repetitions; i++) run();
      ns[part] += (now() - start) / repetitions;
      return result;
    };
    const partsOfCalls = async (count: number): Promise<typeof ns> => {
      const calls = prepareCalls(count);
      ns.decodingNs = ns.stackTraceNs = 0;
      try {
        await runOnThread(() => calls.call());
      } finally {
        calls.dispose?.();
      }
      return { decodingNs: ns.decodingNs / count, stackTraceNs: ns.stackTraceNs / count };
    };
    manager.decodeArgs = function (...args) {
      inArguments = true;
      try {
        return decodeArgs.apply(this, args);
      } finally {
        inArguments = false;
      }
    };
    manager.decodeValue = function (decoder, value, what, args) {
      const decode = () => decodeValue.call(this, decoder, value, what, args);
      return inArguments ? timed("decodingNs", decode) : decode();
    };
    stackTrace.build = function (settings, request) {
      const buildOnce = () => build.call(this, settings, request);
      return settings.nativeStackTrace || settings.javaStackTrace ? timed("stackTraceNs", buildOnce) : buildOnce();
    };
    // Without a jailbreak, an iPhone runs Objective-C hooks through this method, which gets the stack trace as a function.
    const objc = agent?.hookManager("objc") as unknown as { enterSwizzled: Method } | undefined;
    const enterSwizzled = objc?.enterSwizzled;
    if (objc && enterSwizzled) {
      objc.enterSwizzled = function (plan, self, args, buildStackTrace) {
        // It keeps its result for the other hooks of the method, so only the first run counts.
        const buildTimed = () => {
          const start = now();
          const result = buildStackTrace();
          const end = now();
          ns.stackTraceNs += Math.max(0, end - start - (now() - end));
          return result;
        };
        return enterSwizzled.call(this, plan, self, args, plan.recordsStackTrace ? buildTimed : buildStackTrace);
      };
    }
    try {
      const estimate = await partsOfCalls(MIN_REPETITIONS);
      const estimateNs = estimate.decodingNs + estimate.stackTraceNs;
      if (estimateNs === 0) return {};
      repetitions = Math.max(MIN_REPETITIONS, Math.min(MAX_REPETITIONS, Math.ceil(REPETITION_NS_PER_CALL / estimateNs)));
      const count = Math.max(2, Math.round((roundMs * 1e6) / (estimateNs * repetitions)));
      const measured: (typeof ns)[] = [];
      for (let round = 0; round < rounds; round++) measured.push(await partsOfCalls(count));
      return {
        ...(estimate.decodingNs > 0 && { decodingNs: measured.map(({ decodingNs }) => decodingNs) }),
        ...(estimate.stackTraceNs > 0 && { stackTraceNs: measured.map(({ stackTraceNs }) => stackTraceNs) }),
      };
    } finally {
      Object.assign(manager, { decodeArgs, decodeValue });
      stackTrace.build = build;
      // The method of the class counts again.
      delete (objc as Partial<typeof objc> | undefined)?.enterSwizzled;
    }
  }

  // Without the time that the call from JavaScript into the loop takes.
  async function measureSeries({ prepareCalls, runOnThread, runOnOwnThread = runOnThread }: BenchmarkCase, rounds: number) {
    const seriesNs: Record<string, number[]> = {};
    for (const count of CALL_SERIES) {
      const measured: number[] = (seriesNs[count] = []);
      for (let round = 0; round < rounds * SERIES_PER_ROUND; round++) {
        const [none, calls] = [0, count].map(prepareCalls);
        const ns = await runOnOwnThread(() => {
          none.call();
          const { wallNs: callOfLoopNs } = measure(none.call);
          return measure(calls.call).wallNs - callOfLoopNs;
        });
        measured.push(Math.max(0, ns));
        for (const { dispose } of [none, calls]) dispose?.();
      }
    }
    return seriesNs;
  }

  function measureRepeatedly(run: () => unknown, { rounds, roundMs }: Options): number[] {
    const now = clockReader();
    const nsPerRun = (repetitions: number): number => {
      const start = now();
      for (let i = 0; i < repetitions; i++) run();
      return (now() - start) / repetitions;
    };
    nsPerRun(MIN_REPETITIONS);
    const repetitions = Math.max(MIN_REPETITIONS, Math.round((roundMs * 1e6) / nsPerRun(MIN_REPETITIONS)));
    return Array.from({ length: rounds }, () => nsPerRun(repetitions));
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
      ...systemVersion(),
      kernel: kernelRelease(),
      codeSigningPolicy: Process.codeSigningPolicy,
      modules: Process.enumerateModules().length,
    }),
    caseNames: () => allCases().map(({ name }) => name),
    // Calls the target on all threads as often as it can. The host counts the events that arrive.
    async load(index: number, { threads, durationMs }: LoadOptions): Promise<LoadResult> {
      const { name, config, prepareCalls, runOnOwnThread = runOnNewThread, unavailable } = allCases()[index];
      if (!config || unavailable) throw new Error(unavailable ?? "no hook");
      sendsEvents = true;
      const unhook = await hook(allCases()[index]);
      const { eventSender } = agent as unknown as { eventSender: { droppedCount: number; size: number } };
      const busyCalls = Array.from({ length: threads }, () => prepareCalls(CALLS_AT_ONCE));
      try {
        const droppedBefore = eventSender.droppedCount;
        const deadline = clockReader()() + durationMs * 1e6;
        const calls = await Promise.all(
          busyCalls.map(({ call }) =>
            runOnOwnThread(() => {
              const now = clockReader();
              let calls = 0;
              for (; now() < deadline; calls += CALLS_AT_ONCE) call();
              return calls;
            }),
          ),
        );
        await settled(() => -eventSender.size, 0, STRESS_EVENTS_TIMEOUT_MS);
        return { name, calls: calls.reduce((sum, count) => sum + count, 0), dropped: eventSender.droppedCount - droppedBefore };
      } finally {
        await unhook();
        for (const calls of busyCalls) calls.dispose?.();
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
      const { name, calls, config, decodeAlone, unavailable } = benchmarkCase;
      if (unavailable) return { name, calls, error: unavailable };
      if (decodeAlone) {
        const decodingNs = await benchmarkCase.runOnThread(() => decodeAlone((decode) => measureRepeatedly(decode, { rounds, roundMs })));
        return { name, calls, decodingNs };
      }
      sendsEvents = false;
      lastEvent = undefined;
      const unhook = await hook(benchmarkCase);
      try {
        if (benchmarkCase.onlyParts) {
          const parts = await measureParts(benchmarkCase, { rounds, roundMs });
          await settled(() => (lastEvent ? 1 : 0), 1);
          return { name, calls, ...parts, ...framesOfLastEvent() };
        }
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
        if (config && calls === "recorded" && !benchmarkCase.onlyWholeCalls)
          Object.assign(result, await measureParts(benchmarkCase, { rounds, roundMs }));
        Object.assign(result, framesOfLastEvent());
        if (benchmarkCase.decodes) checkDecodedValues(benchmarkCase.decodes);
        if (benchmarkCase.measuresSeries) result.seriesNs = await measureSeries(benchmarkCase, rounds);
        return result;
      } finally {
        await unhook();
      }
    },
  };
}
