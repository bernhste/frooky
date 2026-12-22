import { FrookyAgent } from "../src/FrookyAgent";
import { moduleRegistry } from "../src/gum/moduleRegistry";
import { moduleExports } from "../src/native/hook/nativeAddressResolver";
import type { PlatformSpec } from "../src/shared/entryPoint";
import type { InputFrookyConfig } from "../src/shared/frookyConfig";
import type { Hook, HookKind } from "../src/shared/hook/hook";
import { HookManager } from "../src/shared/hook/hookManager";
import { compileNamePattern } from "../src/shared/namePattern";
import { sleepMilliseconds } from "../src/shared/utils";
import { clockReader } from "./clock";
import { runOnNewThread } from "./harness";
import type { StepResult } from "./installSteps";
import { Stopwatch } from "./installSteps";

export type InstallCase = {
  name: string;
  hookCollections: object[];
  // No class matches, so the time is that of the search.
  matchesNothing?: boolean;
};

export type StepCase = {
  // The first hook on another function, as it also does what all later hooks need only once.
  setup: object;
  hooks: object;
  // Calls `onLookup` whenever frooky starts to look for the functions or methods of a library, class or type that it found.
  watchLookup: (onLookup: () => void, watch: Stopwatch) => void;
};

// Runs `before` whenever `owner[name]()` is called.
export function callBefore(owner: object, name: string, before: () => void): void {
  const methods = owner as Record<string, (...args: unknown[]) => unknown>;
  const method = methods[name];
  methods[name] = function (...args) {
    before();
    return method.apply(this, args);
  };
}

export type InstallResult = { name: string; hooks: number; totalNs: number; installNs: number; longestWaitNs: number };

// What frooky searches for a wildcard: the classes, types or libraries that match it, or all if none does, and the methods or functions
// that it compares with a wildcard in their name.
export type LookupSize = { types?: number; members?: number };
export type FindTypes = (collection: Record<string, unknown>, matchesNothing: boolean) => { countMembers: () => number }[] | number;

const CONFIG_ID = "benchmark";
const PAUSE_US = 1000;

const usleep = new NativeFunction(Module.getGlobalExportByName("usleep"), "int", ["uint"]);

// A thread that needs the JavaScript lock every millisecond, as a thread of the app does that calls hooked functions.
async function watchLongestWait(): Promise<{ reset: () => void; stop: () => Promise<number> }> {
  let running = true;
  let longestNs = 0;
  const finished = runOnNewThread(() => {
    const now = clockReader();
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

export function functionCases(functionsOfLibraries: Record<string, string[]>): InstallCase[] {
  const hooksOf = (libraries: number, functions: number) =>
    Object.entries(functionsOfLibraries)
      .slice(0, libraries)
      .map(([module, names]) => ({ module, hooks: names.slice(0, functions) }));
  return [
    { name: "native: 1 function", hookCollections: hooksOf(1, 1) },
    { name: "native: 10 functions of 10 libraries", hookCollections: hooksOf(10, 1) },
    { name: "native: 100 functions of 10 libraries", hookCollections: hooksOf(10, 10) },
  ];
}

function findModules({ module: name }: Record<string, unknown>, matchesNothing: boolean): ReturnType<FindTypes> {
  const modules = [...moduleRegistry.modules()];
  if (matchesNothing) return modules.length;
  const pattern = compileNamePattern(name as string);
  return modules
    .filter((module) => pattern.test(module.name))
    .map((module) => ({ countMembers: () => moduleExports(module, true).functions().length }));
}

function lookupSizeOf({ hookCollections, matchesNothing = false }: InstallCase, findTypes: FindTypes): LookupSize {
  const collection = hookCollections[0] as Record<string, unknown> & { hooks: unknown[] };
  const scope = collection.module ?? collection.javaClass ?? collection.objcClass ?? collection.swiftStruct;
  const hasTypePattern = String(scope).includes("*") || collection.includeSubclasses === true;
  const hasMemberPattern = String(collection.hooks[0]).includes("*");
  if (!hasTypePattern && !hasMemberPattern) return {};
  const types = (collection.module ? findModules : findTypes)(collection, matchesNothing);
  if (typeof types === "number") return { types };
  return {
    ...(hasTypePattern && { types: types.length }),
    ...(hasMemberPattern && { members: types.reduce((sum, { countMembers }) => sum + countMembers(), 0) }),
  };
}

// Serves one measurement per script, so that all caches of the agent and its bridges are empty, as when frooky starts.
export function createInstallExports(
  spec: PlatformSpec,
  cases: InstallCase[],
  findTypes: FindTypes,
  stepCases: Partial<Record<HookKind, StepCase>>,
): RpcExports {
  let agent: FrookyAgent | undefined;
  const createAgent = () =>
    (agent = new FrookyAgent({
      platform: spec.platform,
      hookKinds: spec.hookKinds(),
      stackTrace: spec.stackTrace,
      readiness: spec.readiness(),
      logLevel: "error",
      sendEvents() {},
    }));

  return {
    // As on an iPhone without a jailbreak: frooky swizzles Objective-C methods.
    disableCModule() {
      (Process as { codeSigningPolicy: CodeSigningPolicy }).codeSigningPolicy = "required";
    },
    caseNames: () => cases.map(({ name }) => name),
    lookupSize: (index: number): LookupSize => lookupSizeOf(cases[index], findTypes),
    async install(index: number): Promise<InstallResult> {
      const { name, hookCollections, matchesNothing = false } = cases[index];
      const agent = createAgent();
      // Releasing the JavaScript lock, also for a moment, writes the pending hooks into memory, and frooky writes many at once.
      const now = clockReader();
      let installNs = 0;
      let flushes = false;
      const timed = <T>(install: () => T): T => {
        const start = now();
        try {
          return install();
        } finally {
          installNs += now() - start;
        }
      };
      // Runs after all hooks that frooky installs without releasing the lock.
      const flushAfterBatch = () => {
        if (flushes) return;
        flushes = true;
        void Promise.resolve().then(() => {
          flushes = false;
          timed(() => Interceptor.flush());
        });
      };
      for (const kind of ["java", "native", "objc", "swift"] as const) {
        const manager = agent.hookManager(kind);
        if (!manager) continue;
        const registerHooks = manager.registerHooks.bind(manager);
        manager.registerHooks = (hooks: Hook[], source?: string) => {
          flushAfterBatch();
          return timed(() => registerHooks(hooks, source));
        };
      }
      await agent.targetReady;
      const waits = await watchLongestWait();

      waits.reset();
      const start = now();
      await agent.loadFrookyConfig({ hookCollections } as InputFrookyConfig, CONFIG_ID);
      timed(() => Interceptor.flush());
      const end = now();
      const longestWaitNs = await waits.stop();

      const statistics = agent.hookStatistics();
      const states = [...new Set(statistics.map(({ state }) => state))];
      const expected = matchesNothing ? "waiting" : "installed";
      if (states.length !== 1 || states[0] !== expected) throw new Error(`${states.join(", ") || "no hook"} instead of ${expected}`);
      return {
        name,
        hooks: matchesNothing ? 0 : statistics.reduce((sum, { overloads }) => sum + (overloads ?? 1), 0),
        totalNs: end - start,
        installNs,
        longestWaitNs,
      };
    },
    async installInSteps(kind: HookKind): Promise<StepResult> {
      const { setup, hooks, watchLookup } = stepCases[kind]!;
      const agent = createAgent();
      await agent.targetReady;
      let installing = false;
      const watch = new Stopwatch("setup");
      await agent.loadFrookyConfig({ hookCollections: [setup] } as InputFrookyConfig, "setup");
      Interceptor.flush();

      watchLookup(() => {
        if (!installing) watch.switchTo("members");
      }, watch);
      const manager = agent.hookManager(kind)!;
      // All that a manager works out per hook to read and decode the values of a call. The Swift manager has no method of its
      // own for it: the bridge finds the registers of a method while it attaches to it.
      const planners: [object, string[]][] = [
        [HookManager.prototype, ["resolveArgDecoders", "resolveRetTypeDecoder"]],
        [Object.getPrototypeOf(manager), ["planCalls", "prepareHook"]],
      ];
      for (const [owner, names] of planners) {
        const methods = owner as Record<string, ((...args: unknown[]) => unknown) | undefined>;
        for (const name of names) {
          const plan = methods[name];
          if (!plan) continue;
          methods[name] = function (...args) {
            return watch.during("decoders", () => plan.apply(this, args));
          };
        }
      }
      const registerHooks = manager.registerHooks.bind(manager);
      manager.registerHooks = (found: Hook[], source?: string) => {
        watch.switchTo("install");
        installing = true;
        const count = registerHooks(found, source);
        installing = false;
        return count;
      };

      watch.switchTo("types");
      await agent.loadFrookyConfig({ hookCollections: [hooks] } as InputFrookyConfig, "steps");
      watch.switchTo("install");
      Interceptor.flush();
      const stepsNs = watch.stop();
      const statistics = agent.hookStatistics();
      const states = new Set(statistics.map(({ state }) => state));
      if (states.size !== 1 || !states.has("installed")) throw new Error([...states].join());
      return { stepsNs, hooks: statistics.reduce((sum, { overloads }) => sum + (overloads ?? 1), 0) };
    },
    async detach() {
      await agent?.prepareDetach();
      // The watching thread still returns through its callback.
      await sleepMilliseconds(50);
    },
  };
}
