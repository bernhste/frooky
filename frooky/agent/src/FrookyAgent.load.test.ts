import { FrookyAgent } from "./FrookyAgent";
import { DEFAULT_HOOK_SETTINGS } from "./shared/defaultValues";
import type { Hook } from "./shared/hook/hook";
import type { HookManager, LaterHooks } from "./shared/hook/hookManager";
import { normalizeInputParams } from "./shared/inputParsing/inputDecodableTypes";
import { waitUntil } from "./shared/testSupport";
import {
  fakeStackTrace,
  fakeHook,
  fakePlatformHookManager,
  fakeResolvingHookManager,
  resolvedNames,
  hookNames,
  fakeNormalizeCollection,
  createdAgents,
  fakeJavaHookKind,
  createAgent,
  makeConfig,
  warnSpy,
  errorSpy,
  infoSpy,
  summaryLogs,
  useLoggerSpies,
} from "./frookyAgentTestSupport";

describe("FrookyAgent", () => {
  useLoggerSpies();

  describe("loadFrookyConfig()", () => {
    it("calls readiness.holdBack() once hook managers are created", () => {
      const manager = fakePlatformHookManager() as unknown as HookManager<any, any, any>;
      const calls: unknown[][] = [];
      const agent = new FrookyAgent({
        platform: "android",
        hookKinds: [fakeJavaHookKind(fakeNormalizeCollection(), manager)],
        stackTrace: fakeStackTrace,
        readiness: {
          promise: Promise.resolve(),
          isReady: true,
          holdBack: (created) => calls.push([created, created.hookManager("java")]),
        },
        logLevel: "none",
      });
      createdAgents.push(agent);

      expect(calls).toEqual([[agent, manager]]);
    });

    it("resets the settings a kind doesn't support before resolving, without a warning", async () => {
      const rawManager = fakeResolvingHookManager();
      const hooks = [
        {
          javaClass: "com.example.Foo",
          method: "bar",
          hookSettings: { ...DEFAULT_HOOK_SETTINGS, installEarly: true, nativeStackTrace: true, javaStackTrace: true },
        },
        {
          javaClass: "com.example.Foo",
          method: "baz",
          hookSettings: { ...DEFAULT_HOOK_SETTINGS, installEarly: true, nativeStackTrace: true },
        },
      ];
      const { agent } = createAgent(fakeNormalizeCollection(hooks), rawManager as unknown as HookManager<any, any, any>);

      await agent.loadFrookyConfig(makeConfig(), "/tmp/hooks.yaml");

      expect(warnSpy).not.toHaveBeenCalled();
      const resolved = rawManager.resolveHooks.mock.calls[0][0] as typeof hooks;
      expect(resolved.map((hook) => hook.hookSettings)).toEqual([
        { ...DEFAULT_HOOK_SETTINGS, installEarly: false, nativeStackTrace: false, javaStackTrace: true },
        { ...DEFAULT_HOOK_SETTINGS, installEarly: false, nativeStackTrace: false },
      ]);
    });

    it("warns when the declared platform does not match the agent's platform", async () => {
      const rawManager = fakePlatformHookManager();
      const { agent } = createAgent(fakeNormalizeCollection(), rawManager as unknown as HookManager<any, any, any>);

      await agent.loadFrookyConfig(makeConfig({ metadata: { name: "iOS Config", platform: "iOS" } }));

      expect(warnSpy).toHaveBeenCalledWith(
        "The platform declared in the frooky configuration does not match the actual platform (Android). Not all hooks may be valid.",
      );
    });

    it("warns about hook collections of a kind the platform has no hooks for", async () => {
      const rawManager = fakePlatformHookManager();
      const { agent } = createAgent(fakeNormalizeCollection(), rawManager as unknown as HookManager<any, any, any>);

      await agent.loadFrookyConfig(
        makeConfig({
          hookCollections: [
            { objcClass: "NSUserDefaults", hooks: ["setObject:forKey:"] },
            { swiftStruct: "MastgTest", hooks: ["run"] },
          ],
        }),
      );

      expect(warnSpy).toHaveBeenCalledWith("Skipping the Objective-C hook collections of Test Config: Android has no Objective-C hooks");
      expect(warnSpy).toHaveBeenCalledWith("Skipping the Swift hook collections of Test Config: Android has no Swift hooks");
    });

    it("registers exactly the hook collections that resolved successfully and reports their count", async () => {
      const hookA = fakeHook();
      const rawManager = fakePlatformHookManager();
      rawManager.resolveHooks.mockResolvedValue([Promise.resolve([hookA]), Promise.resolve(null)]);
      rawManager.registerHooks.mockReturnValue(1);
      const { agent } = createAgent(
        fakeNormalizeCollection(["normalized-hook-a", "normalized-hook-b"]),
        rawManager as unknown as HookManager<any, any, any>,
      );

      await agent.loadFrookyConfig(makeConfig());

      expect(rawManager.registerHooks).toHaveBeenCalledTimes(1);
      expect(rawManager.registerHooks).toHaveBeenCalledWith([hookA], "Test Config");
      expect(infoSpy).toHaveBeenCalledWith("Loaded Test Config: 2 new; hooked 1 method, 1 not found");
    });

    it("warns once per hook file about installed hooks that can't record a call on this device", async () => {
      const rawManager = fakeResolvingHookManager();
      const hookNamed = (name: string) => fakeHook({ returns: { type: name } as Hook["returns"] });
      // The app calls only the second overload.
      rawManager.resolveHooks.mockImplementation(async (names: string[]) =>
        names.map((name) => Promise.resolve(name === "overloaded" ? [hookNamed(name), hookNamed(name)] : [hookNamed(name)])),
      );
      rawManager.describeInstalledHook.mockImplementation((hook: Hook) => hook.returns!.type);
      const agent = new FrookyAgent({
        platform: "android",
        hookKinds: [
          fakeJavaHookKind(
            fakeNormalizeCollection(["a", "b", "c", "d", "e", "f", "seen", "overloaded"]),
            rawManager as unknown as HookManager<any, any, any>,
          ),
        ],
        stackTrace: fakeStackTrace,
        logLevel: "none",
        unrecordableHooks: (hooks) => hooks.filter((hook, i) => hook.returns!.type !== "seen" && i !== hooks.length - 1),
      });
      createdAgents.push(agent);

      await agent.loadFrookyConfig(makeConfig());
      await waitUntil(() => warnSpy.mock.calls.length > 0, "the warning");

      expect(warnSpy.mock.calls).toHaveLength(1);
      expect(warnSpy.mock.calls[0][0]).toMatch(/^6 hooked functions of Test Config can't record anything \(a, b, c, d, e, \.\.\.\)\. No binary/);
    });

    it("logs an error and does not throw when the hook manager's resolveHooks() rejects", async () => {
      const rawManager = fakePlatformHookManager();
      rawManager.resolveHooks.mockRejectedValue(new Error("boom"));
      const { agent } = createAgent(fakeNormalizeCollection(["normalized-hook"]), rawManager as unknown as HookManager<any, any, any>);

      await expect(agent.loadFrookyConfig(makeConfig())).resolves.toBeUndefined();

      expect(errorSpy).toHaveBeenCalledWith("Error while resolving java hooks of Test Config: Error: boom");
      expect(rawManager.registerHooks).not.toHaveBeenCalled();
    });

    it("reports every hook as not found when no hook collection resolves", async () => {
      const rawManager = fakePlatformHookManager();
      rawManager.resolveHooks.mockResolvedValue([Promise.resolve(null)]);
      const { agent } = createAgent(fakeNormalizeCollection(["normalized-hook"]), rawManager as unknown as HookManager<any, any, any>);

      await agent.loadFrookyConfig(makeConfig());

      expect(rawManager.registerHooks).not.toHaveBeenCalled();
      expect(infoSpy).toHaveBeenCalledWith("Loaded Test Config: 1 new; hooked nothing, 1 not found");
    });
  });

  describe("loadFrookyConfigs()", () => {
    it("logs an error for a config whose hook manager throws synchronously, and still loads the remaining configs", async () => {
      const rawManager = fakePlatformHookManager();
      // a resolveHooks() that throws (instead of rejecting) only fails its own config
      rawManager.resolveHooks.mockImplementationOnce(() => {
        throw new Error("synchronous boom");
      });
      rawManager.resolveHooks.mockResolvedValueOnce([]);
      const { agent } = createAgent(fakeNormalizeCollection(["normalized-hook"]), rawManager as unknown as HookManager<any, any, any>);

      await agent.loadFrookyConfigs([makeConfig({ metadata: { name: "Broken" } }), makeConfig({ metadata: { name: "Healthy" } })]);

      expect(rawManager.resolveHooks).toHaveBeenCalledTimes(2);
      expect(errorSpy).toHaveBeenCalledWith("Error while resolving java hooks of Broken: Error: synchronous boom");
    });
  });

  describe("loadFrookyConfig() with a config id (reload)", () => {
    function setup(...hookSets: string[][]) {
      const rawManager = fakeResolvingHookManager();
      const normalizeCollection = fakeNormalizeCollection();
      for (const hooks of hookSets) {
        normalizeCollection.mockReturnValueOnce(hooks);
      }
      const { agent } = createAgent(normalizeCollection, rawManager as unknown as HookManager<any, any, any>);
      return { agent, rawManager };
    }

    it("does not resolve or touch any hook when the reloaded config is unchanged", async () => {
      const { agent, rawManager } = setup(["a", "b"], ["b", "a"]);

      await agent.loadFrookyConfig(makeConfig(), "hooks.yaml");
      await agent.loadFrookyConfig(makeConfig(), "hooks.yaml");

      expect(rawManager.resolveHooks).toHaveBeenCalledTimes(1);
      expect(rawManager.unregisterHooks).not.toHaveBeenCalled();
    });

    it("only resolves added hooks and only unregisters removed ones", async () => {
      const { agent, rawManager } = setup(["a", "b"], ["b", "c"]);

      await agent.loadFrookyConfig(makeConfig(), "hooks.yaml");
      await agent.loadFrookyConfig(makeConfig(), "hooks.yaml");

      expect(rawManager.resolveHooks).toHaveBeenCalledTimes(2);
      expect(resolvedNames(rawManager.resolveHooks.mock.calls[1])).toEqual(["c"]);
      expect(rawManager.unregisterHooks).toHaveBeenCalledTimes(1);
      expect(hookNames(rawManager.unregisterHooks.mock.calls[0])).toEqual(["a"]);
    });

    it("resolves and installs an identical declaration only once per config", async () => {
      const { agent, rawManager } = setup(["a", "a"]);

      await agent.loadFrookyConfig(makeConfig(), "hooks.yaml");

      expect(rawManager.resolveHooks).toHaveBeenCalledTimes(1);
      expect(resolvedNames(rawManager.resolveHooks.mock.calls[0])).toEqual(["a"]);
      expect(rawManager.registerHooks).toHaveBeenCalledTimes(1);
    });

    it("installs a declaration once per config that declares it, and removing it from one config keeps the other's", async () => {
      const { agent, rawManager } = setup(["a"], ["a"], []);

      await agent.loadFrookyConfig(makeConfig(), "first.yaml");
      await agent.loadFrookyConfig(makeConfig(), "second.yaml");
      await agent.loadFrookyConfig(makeConfig(), "second.yaml");

      expect(rawManager.registerHooks).toHaveBeenCalledTimes(2);
      const [firstHooks, secondHooks] = rawManager.registerHooks.mock.calls.map((call) => call[0]);
      expect(firstHooks).not.toBe(secondHooks);
      expect(rawManager.unregisterHooks).toHaveBeenCalledTimes(1);
      expect(rawManager.unregisterHooks.mock.calls[0][0]).toBe(secondHooks);
    });

    it("treats configs with different ids independently", async () => {
      const { agent, rawManager } = setup(["a"], ["b"]);

      await agent.loadFrookyConfig(makeConfig(), "first.yaml");
      await agent.loadFrookyConfig(makeConfig(), "second.yaml");

      expect(rawManager.resolveHooks).toHaveBeenCalledTimes(2);
      expect(rawManager.unregisterHooks).not.toHaveBeenCalled();
    });

    it("never keeps a hook that was removed while it was still resolving", async () => {
      const { agent, rawManager } = setup(["slow"], []);
      let resolveSlow: (hooks: Hook[]) => void = () => {};
      rawManager.resolveHooks.mockImplementationOnce(async () => [new Promise<Hook[]>((resolve) => (resolveSlow = resolve))]);

      const firstLoad = agent.loadFrookyConfig(makeConfig(), "hooks.yaml");
      await agent.loadFrookyConfig(makeConfig(), "hooks.yaml");
      const hooks = [fakeHook()];
      resolveSlow(hooks);
      await firstLoad;

      expect(rawManager.registerHooks).not.toHaveBeenCalled();
      // native hooks are installed while their module loads, before resolveHooks() resolves
      expect(rawManager.unregisterHooks).toHaveBeenCalledWith(hooks);
    });

    it("does not retry unchanged hooks that were not found in the previous version", async () => {
      const { agent, rawManager } = setup(["a", "b"], ["a", "c"]);
      rawManager.resolveHooks.mockResolvedValueOnce([Promise.resolve(null), Promise.resolve([fakeHook()])]);

      await agent.loadFrookyConfig(makeConfig(), "hooks.yaml");
      await agent.loadFrookyConfig(makeConfig(), "hooks.yaml");

      expect(rawManager.resolveHooks).toHaveBeenCalledTimes(2);
      expect(resolvedNames(rawManager.resolveHooks.mock.calls[1])).toEqual(["c"]);
    });

    it("retries only the hooks that were not found when asked to, leaving installed ones in place", async () => {
      const { agent, rawManager } = setup(["a", "b"], ["a", "b"]);
      rawManager.resolveHooks.mockResolvedValueOnce([Promise.resolve(null), Promise.resolve([fakeHook()])]);

      await agent.loadFrookyConfig(makeConfig(), "/tmp/hooks.yaml");
      await agent.loadFrookyConfig(makeConfig(), "/tmp/hooks.yaml", true);

      expect(rawManager.resolveHooks).toHaveBeenCalledTimes(2);
      expect(resolvedNames(rawManager.resolveHooks.mock.calls[1])).toEqual(["a"]);
      expect(rawManager.unregisterHooks).not.toHaveBeenCalled();
      expect(summaryLogs()[1]).toBe("Reloaded hooks.yaml: 1 retried, 1 unchanged; hooked 1 method");
    });

    it("stops the lookups of a declaration it retries before resolving it again", async () => {
      const { agent, rawManager } = setup(["a"], ["a"]);
      const cancelled: string[] = [];
      rawManager.resolveHooks.mockImplementationOnce(async (_declarations: unknown[], _source: string, laterHooks: LaterHooks<Hook[]>) => {
        laterHooks.onRemoved(0, () => cancelled.push("first lookup"));
        return [Promise.resolve(null)];
      });

      await agent.loadFrookyConfig(makeConfig(), "hooks.yaml");
      expect(cancelled).toEqual([]);
      await agent.loadFrookyConfig(makeConfig(), "hooks.yaml", true);

      expect(cancelled).toEqual(["first lookup"]);
      expect(rawManager.resolveHooks).toHaveBeenCalledTimes(2);
    });

    it("logs one summary line per load", async () => {
      const { agent } = setup(["a", "b"], ["b", "c"]);

      await agent.loadFrookyConfig(makeConfig(), "/tmp/hooks.yaml");
      await agent.loadFrookyConfig(makeConfig(), "/tmp/hooks.yaml");

      expect(summaryLogs()).toEqual([
        "Loaded hooks.yaml: 2 new; hooked 2 methods",
        "Updated hooks.yaml: 1 new, 1 removed, 1 unchanged; hooked 1 method",
      ]);
    });

    it("counts a changed declaration of the same method as updated", async () => {
      const rawManager = fakeResolvingHookManager();
      const normalizeCollection = fakeNormalizeCollection();
      const before = { javaClass: "com.example.Foo", method: "bar" };
      const after = { javaClass: "com.example.Foo", method: "bar", params: normalizeInputParams(["int"]) };
      const other = { javaClass: "com.example.Foo", method: "baz" };
      normalizeCollection.mockReturnValueOnce([before, other]);
      normalizeCollection.mockReturnValueOnce([after]);
      const { agent } = createAgent(normalizeCollection, rawManager as unknown as HookManager<any, any, any>);

      await agent.loadFrookyConfig(makeConfig(), "/tmp/hooks.yaml");
      await agent.loadFrookyConfig(makeConfig(), "/tmp/hooks.yaml");

      expect(summaryLogs()[1]).toBe("Updated hooks.yaml: 1 updated, 1 removed; hooked 1 method");
    });
  });
});
