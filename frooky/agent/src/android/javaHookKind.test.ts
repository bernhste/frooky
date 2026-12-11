import { FrookyAgent } from "../FrookyAgent";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../shared/defaultValues";
import { InputFrookyConfig } from "../shared/frookyConfig";
import { FrookySettings } from "../shared/frookySettings";
import { normalizeKindHooks } from "../shared/hook/hookKind";
import { logger } from "../shared/logger";
import { AndroidHookManager } from "./hook/androidHookManager";
import { AndroidHookNormalizer } from "./hook/androidHookNormalizer";
import { androidHookKinds, javaHookKind } from "./javaHookKind";
import { TargetReady } from "./targetReady";

const defaultSettings: FrookySettings = {
  hookSettings: { ...DEFAULT_HOOK_SETTINGS },
  decoderSettings: { ...DEFAULT_BASE_DECODER_SETTINGS },
};

describe("javaHookKind()", () => {
  let warnSpy: Mock;

  beforeEach(() => {
    warnSpy = spyOn(logger, "warn");
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  function fakeTargetReady(): { targetReady: TargetReady; holdBackCalls: unknown[][] } {
    const holdBackCalls: unknown[][] = [];
    const targetReady = {
      promise: Promise.resolve(),
      holdBackApp: (...args: unknown[]) => holdBackCalls.push(args),
    } as unknown as TargetReady;
    return { targetReady, holdBackCalls };
  }

  it("registers Java and native kinds in androidHookKinds()", () => {
    const { targetReady } = fakeTargetReady();
    const kinds = androidHookKinds(targetReady);

    expect(kinds.map(({ kind, name, hooksMethods }) => [kind, name, hooksMethods])).toEqual([
      ["java", "Java", true],
      ["native", "native", false],
    ]);
    expect(kinds[0].normalizer).toBeInstanceOf(AndroidHookNormalizer);
  });

  it("describes targets and lookups with and without a custom classLoader", () => {
    const { targetReady } = fakeTargetReady();
    const kind = javaHookKind(targetReady);
    const plain = {
      javaClass: "com.example.Foo",
      method: "bar",
      hookSettings: DEFAULT_HOOK_SETTINGS,
      decoderSettings: DEFAULT_BASE_DECODER_SETTINGS,
    };
    const custom = { ...plain, classLoader: "com.example.PluginLoader" };

    expect(kind.describeTarget(plain)).toBe("com.example.Foo.bar");
    expect(kind.lookupKey(plain)).toBe("com.example.Foo");
    expect(kind.describeLookup(plain)).toBe("Java class 'com.example.Foo'");
    expect(kind.lookupKey(custom)).toBe("com.example.Foo@com.example.PluginLoader");
    expect(kind.describeLookup(custom)).toBe("Java class 'com.example.Foo' from class loader 'com.example.PluginLoader'");
  });

  it("holds the app back via onAgentCreated rather than inside createManager", () => {
    const { targetReady, holdBackCalls } = fakeTargetReady();
    const kind = javaHookKind(targetReady);
    const handled = Promise.resolve();
    const agent = { whenTargetReadyHandled: () => handled } as unknown as FrookyAgent;

    const manager = kind.createManager(agent);
    expect(manager).toBeInstanceOf(AndroidHookManager);
    expect(holdBackCalls).toEqual([]);

    kind.onAgentCreated!(agent, manager);
    expect(holdBackCalls).toEqual([[manager, handled]]);
  });

  it("warns once per file and disables early and nativeStackTrace on Java hooks without warning on skipped blocked methods", () => {
    const { targetReady } = fakeTargetReady();
    const kind = javaHookKind(targetReady);
    const config: InputFrookyConfig = {
      hookCollections: [
        { javaClass: "java.lang.Object", hookSettings: { early: true, nativeStackTrace: true }, hooks: ["$init"] },
        { javaClass: "com.example.Foo", hookSettings: { early: true, nativeStackTrace: true, javaStackTrace: true }, hooks: ["bar", "baz"] },
      ],
    };

    const hooks = normalizeKindHooks(kind, config, defaultSettings, "hooks.yaml");

    expect(hooks.map((hook) => [hook.method, hook.hookSettings])).toEqual([
      ["bar", { ...DEFAULT_HOOK_SETTINGS, javaStackTrace: true }],
      ["baz", { ...DEFAULT_HOOK_SETTINGS, javaStackTrace: true }],
    ]);
    expect(warnSpy.mock.calls.map((call) => String(call[0])).slice(1)).toEqual([
      "Ignoring 'nativeStackTrace: true' on Java hooks of hooks.yaml: Java hooks have no native call context",
      "Ignoring 'early: true' on Java hooks of hooks.yaml: only native hooks on Android wait for targetReady",
    ]);
  });
});
