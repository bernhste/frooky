import { FrookyAgent } from "../FrookyAgent";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../shared/defaultValues";
import { InputFrookyConfig } from "../shared/frookyConfig";
import { FrookySettings } from "../shared/frookySettings";
import { normalizeKindHooks } from "../shared/hook/hookKind";
import { InputJavaHookCollection } from "../shared/inputParsing/inputJavaHookCollection";
import { logger } from "../shared/logger";
import { JavaHookManager } from "./hook/javaHookManager";
import { androidHookKinds, javaHookKind } from "./javaHookKind";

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

  it("registers Java and native kinds in androidHookKinds()", () => {
    const kinds = androidHookKinds();

    expect(kinds.map(({ kind, name, hooksMethods }) => [kind, name, hooksMethods])).toEqual([
      ["java", "Java", true],
      ["native", "native", false],
    ]);
    expect(kinds[0].createManager({} as FrookyAgent)).toBeInstanceOf(JavaHookManager);
  });

  it("describes targets and lookups with and without a custom classLoader", () => {
    const kind = javaHookKind();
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

  it("collects hooks across Java collections, ignores non-Java collections and cascades settings to overloads", () => {
    const kind = javaHookKind();
    const fileSettings: FrookySettings = {
      hookSettings: { ...DEFAULT_HOOK_SETTINGS, maxStackFrames: 10, callerFilter: { startsWith: "file" } },
      decoderSettings: { ...DEFAULT_BASE_DECODER_SETTINGS, maxDepth: 3 },
    };
    const javaCollection: InputJavaHookCollection = {
      javaClass: "com.example.Foo",
      hookSettings: { maxStackFrames: 20 },
      decoderSettings: { maxItems: 7 },
      hooks: [
        "plain",
        {
          method: "overridden",
          hookSettings: { maxStackFrames: 30 },
          decoderSettings: { decoder: "bitmask" },
          overloads: [
            {
              params: [["int", "flags", { decoderOptions: { constants: { B: 2 } } }]],
              returns: { maxItems: 9 },
            },
          ],
        },
      ],
    };
    const config: InputFrookyConfig = {
      hookCollections: [{ module: "libc.so", hooks: ["atoi"] }, javaCollection, { javaClass: "com.example.Bar", hooks: ["baz"] }],
    };

    const [plain, overridden, baz] = normalizeKindHooks(kind, config, fileSettings, "hooks.yaml");

    expect([plain.method, overridden.method, baz.method]).toEqual(["plain", "overridden", "baz"]);
    expect(plain.hookSettings).toEqual({ ...DEFAULT_HOOK_SETTINGS, maxStackFrames: 20, callerFilter: { matches: "^file" } });
    expect(plain.decoderSettings).toEqual({ maxDepth: 3, maxItems: 7, maxLength: 1000, byteFormat: "auto" });
    expect(overridden.hookSettings).toEqual({ ...DEFAULT_HOOK_SETTINGS, maxStackFrames: 30, callerFilter: { matches: "^file" } });
    expect(overridden.overloads![0].params[0].settings).toEqual({
      ...DEFAULT_DECODER_SETTINGS,
      maxDepth: 3,
      maxItems: 7,
      decoder: "bitmask",
      decoderOptions: { constants: { B: 2 } },
    });
    expect(overridden.overloads![0].returns).toEqual({ maxDepth: 3, maxItems: 9, maxLength: 1000, byteFormat: "auto", decoder: "bitmask" });
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("warns once per file and disables early and nativeStackTrace on Java hooks without warning on skipped blocked methods", () => {
    const kind = javaHookKind();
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
