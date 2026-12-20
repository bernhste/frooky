import { FrookyAgent } from "./FrookyAgent";
import { hookedAddresses } from "./gum/hookedAddresses";
import { detectUnsafeContext } from "./gum/unsafeContext";
import { nativeHookKind } from "./native/nativeHookKind";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "./shared/defaultValues";
import { BaseEvent } from "./shared/event/baseEvent";
import { HookEvent } from "./shared/event/hookEvent";
import { InputFrookyConfig } from "./shared/frookyConfig";
import { countFilteredCall, Hook } from "./shared/hook/hook";
import { HookProgress } from "./shared/hook/hookDescriptions";
import { defineHookKind, HookKindDefinition } from "./shared/hook/hookKind";
import { HookManager, LaterHooks } from "./shared/hook/hookManager";
import { LookupHandlers, watchLookup } from "./shared/hook/watchLookup";
import { normalizeInputParams } from "./shared/inputParsing/inputDecodableTypes";
import { InputJavaHookCollection, isJavaHookCollection } from "./shared/inputParsing/inputJavaHookCollection";
import { logger, LogLevel } from "./shared/logger";
import { ImmediateReadiness, Readiness } from "./shared/platform";
import { PlatformStackTrace } from "./shared/platformStackTrace";
import { LIBC, runOnNewThread, waitUntil, within } from "./shared/testSupport";

class TestEvent extends HookEvent {
  readonly type = "hook-test";

  constructor(readonly label: string) {
    super();
  }

  protected targetFields(): Record<string, unknown> {
    return { label: this.label };
  }

  describeTarget(): string {
    return this.label;
  }
}

const fakeStackTrace: PlatformStackTrace = { build: () => ({ javaStackTrace: [], nativeStackTrace: [] }) };

function fakeHook(overrides: Partial<Hook> = {}): Hook {
  return { hookSettings: DEFAULT_HOOK_SETTINGS, decoderSettings: DEFAULT_BASE_DECODER_SETTINGS, ...overrides };
}

// FrookyAgent only calls resolveHooks()/registerHooks()/unregisterHooks()/prepareDetach() on the platform hook manager
function fakePlatformHookManager(): {
  resolveHooks: Mock;
  registerHooks: Mock;
  unregisterHooks: Mock;
  describeInstalledHook: Mock;
  otherHooksOnSameFunction: Mock;
  prepareDetach: Mock;
} {
  return {
    resolveHooks: fn(async (): Promise<Promise<Hook[] | null>[]> => []),
    registerHooks: fn((): number => 0),
    unregisterHooks: fn((): void => {}),
    describeInstalledHook: fn((): string | undefined => undefined),
    otherHooksOnSameFunction: fn((): Hook[] => []),
    prepareDetach: fn(async (): Promise<void> => {}),
  };
}

// resolves every normalized hook (a string in these tests) to one fake hook tagged with its name
function fakeResolvingHookManager(): {
  resolveHooks: Mock;
  registerHooks: Mock;
  unregisterHooks: Mock;
  describeInstalledHook: Mock;
  otherHooksOnSameFunction: Mock;
  prepareDetach: Mock;
} {
  const manager = fakePlatformHookManager();
  manager.resolveHooks.mockImplementation(async (declarations: string[]) =>
    declarations.map((name) => Promise.resolve([fakeHook({ returns: { type: name } as Hook["returns"] })])),
  );
  manager.registerHooks.mockImplementation((hooks: Hook[]) => hooks.length);
  return manager;
}

function resolvedNames(call: unknown[]): string[] {
  return call[0] as string[];
}

function hookNames(call: unknown[]): string[] {
  return (call[0] as Hook[]).map((hook) => hook.returns!.type);
}

type FakeJavaHook = string | { javaClass: string; method: string; classLoader?: string };

function fakeNormalizeCollection(normalizedHooks: unknown[] = []): Mock {
  return fn(() => normalizedHooks);
}

const createdAgents: FrookyAgent[] = [];

function fakeJavaHookKind(normalizeCollection: Mock, manager: HookManager<any, any, any>): HookKindDefinition {
  return defineHookKind<FakeJavaHook, InputJavaHookCollection>({
    kind: "java",
    name: "Java",
    hooksMethods: true,
    isCollection: isJavaHookCollection,
    supportedSettings: {
      maxStackFrames: true,
      nativeStackTrace: false,
      javaStackTrace: true,
      callerFilter: true,
      installEarly: false,
    },
    normalizeCollection: normalizeCollection as unknown as () => FakeJavaHook[],
    createManager: () => manager,
    describeTarget: (hook: FakeJavaHook) => (typeof hook === "string" ? hook : `${hook.javaClass}.${hook.method}`),
    lookupKey: (hook: FakeJavaHook) =>
      typeof hook === "string" ? hook : hook.classLoader ? `${hook.javaClass}@${hook.classLoader}` : hook.javaClass,
    describeLookup: (hook: FakeJavaHook) =>
      typeof hook === "string"
        ? `Java class '${hook}'`
        : `Java class '${hook.javaClass}'${hook.classLoader ? ` from class loader '${hook.classLoader}'` : ""}`,
  });
}

function createAgent(
  normalizeCollection: Mock,
  manager: HookManager<any, any, any>,
  reportProgress?: (progress: HookProgress) => void,
  readiness: Readiness = ImmediateReadiness,
  sendEvents: (events: BaseEvent[]) => void = () => {},
  logLevel: LogLevel = "none",
): { agent: FrookyAgent; manager: HookManager<any, any, any> } {
  const agent = new FrookyAgent({
    platform: "android",
    hookKinds: [fakeJavaHookKind(normalizeCollection, manager), nativeHookKind(fakeStackTrace, "android")],
    stackTrace: fakeStackTrace,
    readiness,
    logLevel, // default "none" keeps the constructor's own logging quiet; tests assert on logger.* directly
    reportProgress,
    sendEvents,
  });
  createdAgents.push(agent);
  return { agent, manager };
}

function makeConfig(overrides: Partial<InputFrookyConfig> = {}): InputFrookyConfig {
  return {
    metadata: { name: "Test Config", platform: "Android" },
    settings: { ...DEFAULT_HOOK_SETTINGS, ...DEFAULT_BASE_DECODER_SETTINGS },
    hookCollections: [{ javaClass: "com.example.Test", hooks: [] }],
    ...overrides,
  };
}

describe("FrookyAgent", () => {
  let warnSpy: Mock;
  let errorSpy: Mock;
  let infoSpy: Mock;

  // the per-load summary lines, without the target and parsing info lines
  const summaryLogs = () => infoSpy.mock.calls.map((call) => String(call[0])).filter((msg) => /^(Loaded|Updated|Reloaded) /.test(msg));

  beforeEach(() => {
    warnSpy = spyOn(logger, "warn");
    errorSpy = spyOn(logger, "error");
    infoSpy = spyOn(logger, "info");
  });

  afterEach(async () => {
    await Promise.all(createdAgents.splice(0).map((agent) => agent.prepareDetach()));
    warnSpy.mockRestore();
    errorSpy.mockRestore();
    infoSpy.mockRestore();
  });

  describe("loadFrookyConfig()", () => {
    it("calls readiness.holdBack() once hook managers are created", () => {
      const manager = fakePlatformHookManager() as unknown as HookManager<any, any, any>;
      const calls: [FrookyAgent, HookManager<any, any, any> | undefined][] = [];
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

  describe("prepareDetach()", () => {
    it("unhooks managers, flushes remaining buffered events, and stops the event sender", async () => {
      const sentBatches: BaseEvent[][] = [];
      const rawManager = fakePlatformHookManager();
      const { agent } = createAgent(
        fakeNormalizeCollection(),
        rawManager as unknown as HookManager<any, any, any>,
        undefined,
        ImmediateReadiness,
        (events) => sentBatches.push(events),
      );

      const event1 = new TestEvent("buffered-1");
      const event2 = new TestEvent("buffered-2");
      agent.addEventToLog(event1);
      agent.addEventToLog(event2);
      expect(sentBatches).toEqual([]);

      await agent.prepareDetach();

      expect(rawManager.prepareDetach).toHaveBeenCalledTimes(1);
      expect(sentBatches).toEqual([[event1, event2]]);

      // sender interval is stopped so later events are not sent automatically
      agent.addEventToLog(new TestEvent("after-detach"));
      await new Promise((r) => setTimeout(r, 150));
      expect(sentBatches).toEqual([[event1, event2]]);
    });

    it("flushes pending app-thread console logs before resolving", async () => {
      const consoleLogSpy = spyOn(console, "log").mockImplementation(() => {});
      const rawManager = fakePlatformHookManager();
      createAgent(fakeNormalizeCollection(), rawManager as unknown as HookManager<any, any, any>, undefined, ImmediateReadiness, () => {}, "info");
      const agent = createdAgents[createdAgents.length - 1];
      consoleLogSpy.mockClear();

      runOnNewThread(() => {
        logger.info("app-thread-log");
      });
      expect(consoleLogSpy).not.toHaveBeenCalled();

      await agent.prepareDetach();

      expect(consoleLogSpy).toHaveBeenCalledWith("app-thread-log");
      consoleLogSpy.mockRestore();
    });

    it("keeps multiple FrookyAgent instances isolated with independent event senders", async () => {
      const sentA: BaseEvent[] = [];
      const sentB: BaseEvent[] = [];
      const { agent: agentA } = createAgent(
        fakeNormalizeCollection(),
        fakePlatformHookManager() as unknown as HookManager<any, any, any>,
        undefined,
        ImmediateReadiness,
        (events) => sentA.push(...events),
      );
      const { agent: agentB } = createAgent(
        fakeNormalizeCollection(),
        fakePlatformHookManager() as unknown as HookManager<any, any, any>,
        undefined,
        ImmediateReadiness,
        (events) => sentB.push(...events),
      );

      const eventA = new TestEvent("from-a");
      const eventB = new TestEvent("from-b");
      agentA.addEventToLog(eventA);
      agentB.addEventToLog(eventB);

      await agentA.prepareDetach();
      expect(sentA).toEqual([eventA]);
      // detaching agentA does not flush or stop agentB
      expect(sentB).toEqual([]);

      await agentB.prepareDetach();
      expect(sentB).toEqual([eventB]);
    });

    it("flushes a scheduled progress report before detaching", async () => {
      const reports: HookProgress[] = [];
      const rawManager = fakeResolvingHookManager();
      rawManager.resolveHooks.mockImplementationOnce(async () => [[fakeHook()]]);
      const { agent } = createAgent(
        fakeNormalizeCollection([{ javaClass: "com.example.A", method: "one" }]),
        rawManager as unknown as HookManager<any, any, any>,
        (progress) => reports.push(progress),
      );

      await agent.loadFrookyConfig(makeConfig(), "hooks.yaml");
      expect(reports).toEqual([]);

      await agent.prepareDetach();

      expect(reports).toEqual([{ hooked: 1, resolving: 0, waiting: 0, notFound: 0 }]);
    });

    it("checkFrookyConfigs() resolves declarations without registering hooks", async () => {
      const rawManager = fakeResolvingHookManager();
      const pending = new Promise<Hook[] | null>(() => {});
      rawManager.resolveHooks.mockImplementationOnce(async () => [[fakeHook()], { waiting: pending }, null]);
      const declarations = [
        { javaClass: "com.example.A", method: "found" },
        { javaClass: "com.example.B", method: "late" },
        { javaClass: "com.example.A", method: "missing" },
      ];
      const { agent } = createAgent(fakeNormalizeCollection(declarations), rawManager as unknown as HookManager<any, any, any>);

      const checked = await agent.checkFrookyConfigs([makeConfig()], ["a/b.yaml"]);

      expect(rawManager.registerHooks).not.toHaveBeenCalled();
      expect(checked).toEqual([
        { config: "a/b.yaml", target: "com.example.A.found", state: "resolved" },
        { config: "a/b.yaml", target: "com.example.B.late", state: "waiting" },
        { config: "a/b.yaml", target: "com.example.A.missing", state: "notFound" },
      ]);
    });
  });
});

export {};
