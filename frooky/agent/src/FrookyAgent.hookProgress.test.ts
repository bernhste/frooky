import { FrookyAgent } from "./FrookyAgent";
import { hookedAddresses } from "./gum/hookedAddresses";
import { detectUnsafeContext } from "./gum/unsafeContext";
import { nativeHookKind } from "./native/nativeHookKind";
import type { Hook } from "./shared/hook/hook";
import { countFilteredCall } from "./shared/hook/hook";
import type { HookProgress } from "./shared/hook/hookDescriptions";
import type { HookManager, LaterHooks } from "./shared/hook/hookManager";
import type { LookupHandlers } from "./shared/hook/watchLookup";
import { watchLookup } from "./shared/hook/watchLookup";
import type { Readiness } from "./shared/platform";
import { ImmediateReadiness } from "./shared/platform";
import type { PlatformStackTrace } from "./shared/platformStackTrace";
import { LIBC, waitUntil, within } from "./shared/testSupport";
import {
  TestEvent,
  fakeStackTrace,
  fakeHook,
  fakePlatformHookManager,
  fakeResolvingHookManager,
  hookNames,
  fakeNormalizeCollection,
  createdAgents,
  fakeJavaHookKind,
  createAgent,
  makeConfig,
  warnSpy,
  infoSpy,
  summaryLogs,
  useLoggerSpies,
} from "./frookyAgentTestSupport";

describe("FrookyAgent", () => {
  useLoggerSpies();

  describe("hook progress", () => {
    const hookA1 = { javaClass: "com.example.A", method: "one" };
    const hookA2 = { javaClass: "com.example.A", method: "two" };
    const hookB = { javaClass: "com.example.B", method: "three" };

    // never resolves, so class A stays resolving instead of waiting
    const notReady: Readiness = { promise: new Promise<void>(() => {}), isReady: false };

    function controlledReadiness(): { readiness: Readiness; markReady: () => void } {
      let ready = false;
      let markReady: () => void = () => {};
      const promise = new Promise<void>((resolve) => {
        markReady = () => {
          ready = true;
          resolve();
        };
      });
      return {
        readiness: {
          promise,
          get isReady() {
            return ready;
          },
        },
        markReady: () => markReady(),
      };
    }

    // finds class B right away; class A isn't loaded at targetReady and waits until the returned function is called
    function setupWithPendingClass(reportProgress?: (progress: HookProgress) => void, readiness: Readiness = ImmediateReadiness) {
      const rawManager = fakeResolvingHookManager();
      let resolveClassA: (hooks: Hook[] | null) => void = () => {};
      const classA = new Promise<Hook[] | null>((resolve) => (resolveClassA = resolve));
      const classALookup = readiness.promise.then(() => ({ waiting: classA }));
      rawManager.resolveHooks.mockImplementationOnce(async () => [classALookup, classALookup, [fakeHook()]]);
      const normalizeCollection = fakeNormalizeCollection([hookA1, hookA2, hookB]);
      const { agent } = createAgent(normalizeCollection, rawManager as unknown as HookManager<any, any, any>, reportProgress, readiness);
      return { agent, rawManager, normalizeCollection, resolveClassA: (hooks: Hook[] | null) => resolveClassA(hooks) };
    }

    it("starts ready with ImmediateReadiness and marks unsafeContext before-ready until a pending readiness resolves", async () => {
      const { agent: immediateAgent } = createAgent(fakeNormalizeCollection(), fakePlatformHookManager() as unknown as HookManager<any, any, any>);
      expect(immediateAgent.isTargetReady).toBe(true);
      expect(detectUnsafeContext()).toBeUndefined();

      const { readiness, markReady } = controlledReadiness();
      const { agent: pendingAgent } = createAgent(
        fakeNormalizeCollection(),
        fakePlatformHookManager() as unknown as HookManager<any, any, any>,
        undefined,
        readiness,
      );
      expect(pendingAgent.isTargetReady).toBe(false);
      expect(detectUnsafeContext()).toBe("before-ready");

      markReady();
      await pendingAgent.whenTargetReadyHandled();
      expect(pendingAgent.isTargetReady).toBe(true);
      expect(detectUnsafeContext()).toBeUndefined();
    });

    it("reports a class that isn't loaded once the lookups at targetReady have run as waiting, and installs its hooks when it loads", async () => {
      const { agent, rawManager, resolveClassA } = setupWithPendingClass();

      await agent.loadFrookyConfig(makeConfig(), "hooks.yaml");

      expect(agent.hookProgress()).toEqual({ hooked: 1, resolving: 0, waiting: 1, notFound: 0 });
      expect(infoSpy).toHaveBeenCalledWith("Java class 'com.example.A' isn't loaded yet. Its hooks are installed when it loads.");
      expect(infoSpy).toHaveBeenCalledWith("Loaded hooks.yaml: 3 new; hooked 1 method, 2 waiting");

      resolveClassA([fakeHook()]);
      await waitUntil(() => agent.hookProgress().waiting === 0, "the hooks of class A");

      expect(agent.hookProgress()).toEqual({ hooked: 3, resolving: 0, waiting: 0, notFound: 0 });
      expect(rawManager.registerHooks).toHaveBeenCalledTimes(3);
    });

    it("reports targetReady as handled once the hooks that waited for it are installed, also while a class is waiting", async () => {
      const { readiness, markReady } = controlledReadiness();
      const { agent, rawManager } = setupWithPendingClass(undefined, readiness);
      // hook B is found right away and installed at targetReady
      rawManager.resolveHooks.mockReset();
      rawManager.resolveHooks.mockImplementationOnce(async () => {
        const classALookup = readiness.promise.then(() => ({ waiting: new Promise<Hook[] | null>(() => {}) }));
        return [classALookup, classALookup, readiness.promise.then(() => [fakeHook()])];
      });
      await agent.loadFrookyConfigs([makeConfig()], ["hooks.yaml"]);
      let handled = false;
      void agent.whenTargetReadyHandled().then(() => (handled = true));

      await new Promise((r) => setTimeout(r, 50));
      expect(handled).toBe(false);
      expect(agent.hookProgress().hooked).toBe(0);

      markReady();
      await agent.whenTargetReadyHandled();

      expect(handled).toBe(true);
      expect(agent.hookProgress().hooked).toBe(1);
    });

    it("lists every declaration with its state and the events, filtered calls and decode time of its hooks", async () => {
      const { agent, rawManager } = setupWithPendingClass();
      await agent.loadFrookyConfig(makeConfig(), "/tmp/hooks.yaml");
      const [installedHook] = rawManager.registerHooks.mock.calls[0][0] as Hook[];
      agent.addEventToLog(new TestEvent("event"), installedHook, 2);
      agent.addEventToLog(new TestEvent("event"), installedHook, 3);
      countFilteredCall(installedHook);

      expect(agent.hookStatistics()).toEqual([
        {
          config: "hooks.yaml",
          target: "com.example.A.one",
          declaration: "com.example.A.one",
          state: "waiting",
          waitsFor: "Java class 'com.example.A'",
          overloads: 0,
          events: 0,
          filtered: 0,
          decodeMs: 0,
          alsoHookedBy: [],
        },
        {
          config: "hooks.yaml",
          target: "com.example.A.two",
          declaration: "com.example.A.two",
          state: "waiting",
          waitsFor: "Java class 'com.example.A'",
          overloads: 0,
          events: 0,
          filtered: 0,
          decodeMs: 0,
          alsoHookedBy: [],
        },
        {
          config: "hooks.yaml",
          target: "com.example.B.three",
          declaration: "com.example.B.three",
          state: "installed",
          waitsFor: "Java class 'com.example.B'",
          overloads: 1,
          events: 2,
          filtered: 1,
          decodeMs: 5,
          alsoHookedBy: [],
        },
      ]);
    });

    it("lists the methods of an installed declaration as its hook manager names them", async () => {
      const { agent, rawManager } = setupWithPendingClass();
      await agent.loadFrookyConfig(makeConfig(), "/tmp/hooks.yaml");
      rawManager.describeInstalledHook.mockReturnValue("com.example.B$Impl.three");

      expect(agent.hookStatistics().map(({ target, declaration }) => [target, declaration])).toEqual([
        ["com.example.A.one", "com.example.A.one"],
        ["com.example.A.two", "com.example.A.two"],
        ["com.example.B$Impl.three", "com.example.B.three"],
      ]);
    });

    it("records the hooks a declaration installs later without registering them again, and unhooks them once removed", async () => {
      const rawManager = fakeResolvingHookManager();
      let later: LaterHooks<Hook[]> | undefined;
      rawManager.resolveHooks.mockImplementationOnce(async (_declarations: unknown[], _source: string, laterHooks: LaterHooks<Hook[]>) => {
        later = laterHooks;
        return [[fakeHook()]];
      });
      const normalizeCollection = fakeNormalizeCollection([hookA1]);
      const { agent } = createAgent(normalizeCollection, rawManager as unknown as HookManager<any, any, any>);
      await agent.loadFrookyConfig(makeConfig(), "hooks.yaml");
      expect(rawManager.registerHooks).toHaveBeenCalledTimes(1);

      expect(later!.wanted(0)).toBe(true);
      const lateHook = fakeHook();
      later!.installed(0, [lateHook]);
      expect(rawManager.registerHooks).toHaveBeenCalledTimes(1);
      expect(agent.hookProgress().hooked).toBe(2);
      expect(agent.hookStatistics().map(({ state, overloads }) => [state, overloads])).toEqual([["installed", 2]]);

      normalizeCollection.mockReturnValueOnce([]);
      await agent.loadFrookyConfig(makeConfig(), "hooks.yaml");
      expect(rawManager.unregisterHooks.mock.calls[0][0] as Hook[]).toContain(lateHook);
      const tooLate = [fakeHook()];
      expect(later!.wanted(0)).toBe(false);
      later!.installed(0, tooLate);
      expect(rawManager.unregisterHooks).toHaveBeenCalledWith(tooLate);
      expect(agent.hookProgress().hooked).toBe(0);
    });

    it("cancels a watchLookup subscription when its declaration is removed while waiting", async () => {
      const rawManager = fakeResolvingHookManager();
      let handlers!: LookupHandlers<string>;
      let stopped = 0;
      rawManager.resolveHooks.mockImplementationOnce(async (declarations: unknown[], source: string, laterHooks: LaterHooks<Hook[]>) =>
        watchLookup<string, Hook>({
          indices: declarations.map((_, i) => i),
          keepMatching: false,
          findNow: () => null,
          hooksFor: (_i, name) => [fakeHook({ returns: { type: name } as Hook["returns"] })],
          install: (hooks) => rawManager.registerHooks(hooks, source) as number,
          installFirstLate: true,
          laterHooks,
          subscribe: (registered) => {
            handlers = registered;
            handlers.markWaiting();
            return () => {
              stopped++;
            };
          },
        }),
      );
      const normalizeCollection = fakeNormalizeCollection([hookA1]);
      const { agent } = createAgent(normalizeCollection, rawManager as unknown as HookManager<any, any, any>);
      await agent.loadFrookyConfig(makeConfig(), "hooks.yaml");
      expect(agent.hookProgress()).toEqual({ hooked: 0, resolving: 0, waiting: 1, notFound: 0 });

      normalizeCollection.mockReturnValueOnce([]);
      await agent.loadFrookyConfig(makeConfig(), "hooks.yaml");

      expect(stopped).toBe(1);
      expect(agent.hookProgress()).toEqual({ hooked: 0, resolving: 0, waiting: 0, notFound: 0 });
      expect(rawManager.registerHooks).not.toHaveBeenCalled();
    });

    it("installs each late pattern match once through watchLookup and unregisters all matches on removal", async () => {
      const rawManager = fakeResolvingHookManager();
      let handlers!: LookupHandlers<string>;
      let stopped = 0;
      rawManager.resolveHooks.mockImplementationOnce(async (declarations: unknown[], source: string, laterHooks: LaterHooks<Hook[]>) =>
        watchLookup<string, Hook>({
          indices: declarations.map((_, i) => i),
          keepMatching: true,
          findNow: () => "First",
          hooksFor: (_i, name) => [fakeHook({ returns: { type: name } as Hook["returns"] })],
          install: (hooks) => rawManager.registerHooks(hooks, source) as number,
          laterHooks,
          subscribe: (registered) => {
            handlers = registered;
            return () => {
              stopped++;
            };
          },
        }),
      );
      const normalizeCollection = fakeNormalizeCollection([{ javaClass: "com.example.*", method: "one" }]);
      const { agent } = createAgent(normalizeCollection, rawManager as unknown as HookManager<any, any, any>);
      await agent.loadFrookyConfig(makeConfig(), "hooks.yaml");
      expect(rawManager.registerHooks).toHaveBeenCalledTimes(1);
      expect(agent.hookProgress().hooked).toBe(1);

      handlers.onFound("Second");
      expect(rawManager.registerHooks).toHaveBeenCalledTimes(2);
      expect(agent.hookProgress().hooked).toBe(2);

      normalizeCollection.mockReturnValueOnce([]);
      await agent.loadFrookyConfig(makeConfig(), "hooks.yaml");
      expect(stopped).toBe(1);
      expect(hookNames(rawManager.unregisterHooks.mock.calls[0])).toEqual(["First", "Second"]);
      expect(agent.hookProgress().hooked).toBe(0);
    });

    it("stops the lookups of a declaration once it is removed, right away if it is removed already", async () => {
      const rawManager = fakeResolvingHookManager();
      const cancelled: string[] = [];
      let later: LaterHooks<Hook[]> | undefined;
      rawManager.resolveHooks.mockImplementationOnce(async (_declarations: unknown[], _source: string, laterHooks: LaterHooks<Hook[]>) => {
        later = laterHooks;
        laterHooks.onRemoved(0, () => cancelled.push("A"));
        laterHooks.onRemoved(1, () => cancelled.push("B"));
        return [Promise.resolve({ waiting: new Promise<Hook[]>(() => {}) }), [fakeHook()]];
      });
      const normalizeCollection = fakeNormalizeCollection([hookA1, hookB]);
      const { agent } = createAgent(normalizeCollection, rawManager as unknown as HookManager<any, any, any>);
      await agent.loadFrookyConfig(makeConfig(), "hooks.yaml");
      expect(agent.hookProgress()).toEqual({ hooked: 1, resolving: 0, waiting: 1, notFound: 0 });

      normalizeCollection.mockReturnValueOnce([hookB]);
      await agent.loadFrookyConfig(makeConfig(), "hooks.yaml");
      expect(cancelled).toEqual(["A"]);
      expect(agent.hookProgress()).toEqual({ hooked: 1, resolving: 0, waiting: 0, notFound: 0 });

      later!.onRemoved(0, () => cancelled.push("A again"));
      expect(cancelled).toEqual(["A", "A again"]);

      normalizeCollection.mockReturnValueOnce([]);
      await agent.loadFrookyConfig(makeConfig(), "hooks.yaml");
      expect(cancelled).toEqual(["A", "A again", "B"]);
    });

    it("handles targetReady without waiting for the lookups of configs loaded after it", async () => {
      const rawManager = fakeResolvingHookManager();
      rawManager.resolveHooks.mockImplementationOnce(async () => [new Promise<Hook[]>(() => {})]);
      const { agent } = createAgent(fakeNormalizeCollection([hookA1]), rawManager as unknown as HookManager<any, any, any>);
      await agent.whenTargetReadyHandled();

      void agent.loadFrookyConfig(makeConfig(), "hooks.yaml");
      await waitUntil(() => agent.hookProgress().resolving === 1, "the lookup of the config");
      await within(agent.whenTargetReadyHandled(), "targetReady to be handled");

      expect(agent.hookProgress().resolving).toBe(1);
    });

    it("handles targetReady when preparing the stack traces at targetReady throws", async () => {
      const throwingStackTrace: PlatformStackTrace = {
        ...fakeStackTrace,
        prepare: () => {
          throw new Error("no Java frames");
        },
      };
      const manager = fakeResolvingHookManager() as unknown as HookManager<any, any, any>;
      const agent = new FrookyAgent({
        platform: "android",
        hookKinds: [fakeJavaHookKind(fakeNormalizeCollection(), manager), nativeHookKind(throwingStackTrace, "android")],
        stackTrace: throwingStackTrace,
        logLevel: "none",
      });
      createdAgents.push(agent);

      await agent.whenTargetReadyHandled();

      expect(agent.isTargetReady).toBe(true);
      expect(warnSpy).toHaveBeenCalledWith(
        "Failed to prepare the stack traces at targetReady, native hooks' stack traces may lack Java frames: Error: no Java frames",
      );
    });

    it("unhooks a waiting hook that loads after its declaration was removed", async () => {
      const { agent, rawManager, normalizeCollection, resolveClassA } = setupWithPendingClass();
      await agent.loadFrookyConfig(makeConfig(), "hooks.yaml");
      normalizeCollection.mockReturnValueOnce([]);
      await agent.loadFrookyConfig(makeConfig(), "hooks.yaml");

      const hooks = [fakeHook()];
      resolveClassA(hooks);
      await waitUntil(() => rawManager.unregisterHooks.mock.calls.length > 0, "the hooks to be unhooked");

      expect(rawManager.unregisterHooks).toHaveBeenCalledWith(hooks);
      expect(agent.hookProgress()).toEqual({ hooked: 0, resolving: 0, waiting: 0, notFound: 0 });
    });

    it("counts installed hooks and the classes still being looked up", async () => {
      const { readiness, markReady } = controlledReadiness();
      const { agent, resolveClassA } = setupWithPendingClass(undefined, readiness);

      const loading = agent.loadFrookyConfig(makeConfig(), "hooks.yaml");
      await waitUntil(() => agent.hookProgress().hooked === 1, "hook B to be installed");

      expect(agent.hookProgress()).toEqual({ hooked: 1, resolving: 1, waiting: 0, notFound: 0 });

      resolveClassA(null);
      markReady();
      await loading;

      expect(agent.hookProgress()).toEqual({ hooked: 1, resolving: 0, waiting: 0, notFound: 2 });
    });

    it("marks a hook whose resolving rejected as not found instead of leaving it resolving", async () => {
      const rawManager = fakeResolvingHookManager();
      rawManager.resolveHooks.mockImplementationOnce(async () => [Promise.reject(new Error("no such overload")), Promise.resolve([fakeHook()])]);
      const { agent } = createAgent(fakeNormalizeCollection([hookA1, hookB]), rawManager as unknown as HookManager<any, any, any>);

      await agent.loadFrookyConfig(makeConfig(), "hooks.yaml");

      expect(agent.hookProgress()).toEqual({ hooked: 1, resolving: 0, waiting: 0, notFound: 1 });
      expect(warnSpy).toHaveBeenCalledWith("Failed to hook com.example.A.one (hooks.yaml): no such overload");
      expect(infoSpy).toHaveBeenCalledWith("Loaded hooks.yaml: 2 new; hooked 1 method, 1 not found");
    });

    it("resolves loadFrookyConfigs() once the hooks that need no event are installed, without waiting for targetReady", async () => {
      const { readiness, markReady } = controlledReadiness();
      const { agent, rawManager, resolveClassA } = setupWithPendingClass(undefined, readiness);

      await agent.loadFrookyConfigs([makeConfig()], ["hooks.yaml"]);

      expect(rawManager.registerHooks).toHaveBeenCalledTimes(1);
      expect(agent.hookProgress()).toEqual({ hooked: 1, resolving: 1, waiting: 0, notFound: 0 });
      expect(summaryLogs()).toEqual([]);

      resolveClassA([fakeHook()]);
      markReady();
      await waitUntil(() => summaryLogs().length > 0, "the summary of hooks.yaml");

      expect(agent.hookProgress()).toEqual({ hooked: 3, resolving: 0, waiting: 0, notFound: 0 });
      expect(summaryLogs()).toEqual(["Loaded hooks.yaml: 3 new; hooked 3 methods"]);
    });

    it("resolves loadFrookyConfigs() for a config without hooks", async () => {
      const { agent } = createAgent(
        fakeNormalizeCollection(),
        fakePlatformHookManager() as unknown as HookManager<any, any, any>,
        undefined,
        notReady,
      );

      await agent.loadFrookyConfigs([makeConfig({ hookCollections: [] })]);
    });

    it("reports the progress, throttled, ending with nothing resolving", async () => {
      const reports: HookProgress[] = [];
      const { readiness, markReady } = controlledReadiness();
      const { agent, resolveClassA } = setupWithPendingClass((progress) => reports.push(progress), readiness);

      const loading = agent.loadFrookyConfig(makeConfig(), "hooks.yaml");
      await waitUntil(() => reports.length === 1, "the first report");
      resolveClassA([fakeHook()]);
      markReady();
      await loading;
      await waitUntil(() => reports.length === 2, "the report of the end");

      expect(reports).toEqual([
        { hooked: 1, resolving: 1, waiting: 0, notFound: 0 },
        { hooked: 3, resolving: 0, waiting: 0, notFound: 0 },
      ]);
    });
  });

  describe("hookStatistics() across hook kinds", () => {
    // a native hook on libc's atoi() and a hook of another kind that its manager installed on the same address
    it("lists the hooks of another kind on the same function and warns about them", async () => {
      const atoi = Process.getModuleByName(LIBC).getExportByName("atoi");
      const rawManager = fakeResolvingHookManager();
      const javaHooks: Hook[] = [];
      rawManager.registerHooks.mockImplementation((hooks: Hook[]) => {
        javaHooks.push(...hooks);
        for (const hook of hooks) hookedAddresses.add("java", hook, atoi, "com.example.A.atoi");
        return hooks.length;
      });
      rawManager.unregisterHooks.mockImplementation((hooks: Hook[]) => hooks.forEach((hook) => hookedAddresses.delete(hook)));
      rawManager.describeInstalledHook.mockReturnValue("com.example.A.atoi");
      const { agent } = createAgent(fakeNormalizeCollection(["com.example.A.atoi"]), rawManager as unknown as HookManager<any, any, any>);
      const config = makeConfig({
        hookCollections: [
          { javaClass: "com.example.A", hooks: [] },
          { module: LIBC, hooks: ["atoi"] },
        ],
      });
      try {
        await agent.loadFrookyConfig(config, "hooks.yaml");

        const alsoHookedBy = agent.hookStatistics().map(({ target, alsoHookedBy }) => [target, alsoHookedBy.map(({ target }) => target)]);
        expect(alsoHookedBy).toEqual([
          ["com.example.A.atoi", [`${LIBC}!atoi`]],
          [`${LIBC}!atoi`, ["com.example.A.atoi"]],
        ]);
        expect(warnSpy.mock.calls.map((call) => String(call[0])).filter((msg) => msg.includes("is the same function as"))).toHaveLength(1);
      } finally {
        await agent.loadFrookyConfig(makeConfig({ hookCollections: [] }), "hooks.yaml");
      }
      expect(javaHooks).toHaveLength(1);
      expect(hookedAddresses.hooksOfOtherKindsAt(javaHooks[0])).toEqual([]);
    });
  });
});
