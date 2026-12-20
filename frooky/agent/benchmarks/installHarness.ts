import { FrookyAgent } from "../src/FrookyAgent";
import { PlatformSpec } from "../src/shared/entryPoint";
import { InputFrookyConfig } from "../src/shared/frookyConfig";
import { Hook } from "../src/shared/hook/hook";
import { sleepMilliseconds } from "../src/shared/utils";
import { CLOCK_MONOTONIC, readClock, runOnNewThread } from "./harness";

export type InstallCase = {
  name: string;
  hookCollections: object[];
  // No class matches, so the time is that of the search.
  matchesNothing?: boolean;
};

export type InstallResult = { name: string; hooks: number; totalNs: number; installNs: number; longestWaitNs: number };

const CONFIG_ID = "benchmark";
const PAUSE_US = 1000;

const usleep = new NativeFunction(Module.getGlobalExportByName("usleep"), "int", ["uint"]);
const now = () => readClock(CLOCK_MONOTONIC);

// A thread that needs the JavaScript lock every millisecond, as a thread of the app does that calls hooked functions.
async function watchLongestWait(): Promise<{ reset: () => void; stop: () => Promise<number> }> {
  let running = true;
  let longestNs = 0;
  const finished = runOnNewThread(() => {
    let start = now();
    while (running) {
      usleep(PAUSE_US);
      const end = now();
      longestNs = Math.max(longestNs, end - start - PAUSE_US * 1000);
      start = end;
    }
  });
  await sleepMilliseconds(50);
  return {
    reset: () => (longestNs = 0),
    async stop() {
      await sleepMilliseconds(5);
      running = false;
      await finished;
      return longestNs;
    },
  };
}

// Serves one measurement per script, so that all caches of the agent and its bridges are empty, as when frooky starts.
export function createInstallExports(spec: PlatformSpec, cases: InstallCase[]): RpcExports {
  let agent: FrookyAgent | undefined;

  return {
    // As on an iPhone without a jailbreak: frooky swizzles Objective-C methods.
    disableCModule() {
      (Process as { codeSigningPolicy: CodeSigningPolicy }).codeSigningPolicy = "required";
    },
    caseNames: () => cases.map(({ name }) => name),
    async install(index: number): Promise<InstallResult> {
      const { name, hookCollections, matchesNothing = false } = cases[index];
      agent = new FrookyAgent({
        platform: spec.platform,
        hookKinds: spec.hookKinds(),
        stackTrace: spec.stackTrace,
        readiness: spec.readiness(),
        logLevel: "error",
        sendEvents() {},
      });
      let installNs = 0;
      for (const kind of ["java", "native", "objc", "swift"] as const) {
        const manager = agent.hookManager(kind);
        if (!manager) continue;
        const registerHooks = manager.registerHooks.bind(manager);
        manager.registerHooks = (hooks: Hook[], source?: string) => {
          const start = now();
          try {
            return registerHooks(hooks, source);
          } finally {
            installNs += now() - start;
          }
        };
      }
      await agent.targetReady;
      const waits = await watchLongestWait();

      waits.reset();
      const start = now();
      await agent.loadFrookyConfig({ hookCollections } as InputFrookyConfig, CONFIG_ID);
      const flushStart = now();
      Interceptor.flush();
      const end = now();
      const longestWaitNs = await waits.stop();

      const statistics = agent.hookStatistics();
      const states = [...new Set(statistics.map(({ state }) => state))];
      const expected = matchesNothing ? "waiting" : "installed";
      if (states.length !== 1 || states[0] !== expected) throw new Error(`${states.join(", ") || "no hook"} instead of ${expected}`);
      return {
        name,
        hooks: matchesNothing ? 0 : statistics.length,
        totalNs: end - start,
        installNs: installNs + end - flushStart,
        longestWaitNs,
      };
    },
    async detach() {
      await agent?.prepareDetach();
      // The watching thread still returns through its callback.
      await sleepMilliseconds(50);
    },
  };
}
