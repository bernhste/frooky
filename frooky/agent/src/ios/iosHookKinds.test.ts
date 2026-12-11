import { FrookyAgent } from "../FrookyAgent";
import { NativeHookManager } from "../native/hook/nativeHookManager";
import { NativeHookNormalizer } from "../native/hook/nativeHookNormalizer";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../shared/defaultValues";
import { InputFrookyConfig } from "../shared/frookyConfig";
import { FrookySettings } from "../shared/frookySettings";
import { normalizeKindHooks } from "../shared/hook/hookKind";
import { logger } from "../shared/logger";
import { iosHookKinds } from "./iosHookKinds";
import { ObjcHookManager } from "./objc/hook/objcHookManager";
import { ObjcHookNormalizer } from "./objc/hook/objcHookNormalizer";
import { SwiftHookManager } from "./swift/hook/swiftHookManager";
import { SwiftHookNormalizer } from "./swift/hook/swiftHookNormalizer";

const settings: FrookySettings = { hookSettings: { ...DEFAULT_HOOK_SETTINGS }, decoderSettings: { ...DEFAULT_BASE_DECODER_SETTINGS } };

// one collection of each kind iOS has, and a native one
const config = {
  hookCollections: [
    { objcClass: "NSURL", hooks: ["-initWithString:"], hookSettings: { nativeStackTrace: true } },
    { module: "libsystem_c.dylib", hooks: ["atoi"] },
    { swiftClass: "MastgSwiftService", hooks: ["greet"] },
    { swiftStruct: "MastgTest", hooks: ["passString"], decoderSettings: { maxItems: 5 } },
    { swiftEnum: "MastgDirection", hooks: ["named(_:)"] },
    { objcClass: "NSUserDefaults", hooks: ["-setObject:forKey:"] },
  ],
} as InputFrookyConfig;

describe("iosHookKinds()", () => {
  let warnSpy: Mock;

  beforeEach(() => {
    warnSpy = spyOn(logger, "warn");
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  it("has Objective-C, Swift and native hooks, each with its normalizer, manager and descriptions", () => {
    const kinds = iosHookKinds();
    const agent = {} as FrookyAgent;

    expect(kinds.map(({ kind, name, hooksMethods }) => [kind, name, hooksMethods])).toEqual([
      ["objc", "Objective-C", true],
      ["swift", "Swift", true],
      ["native", "native", false],
    ]);
    expect(kinds[0].normalizer).toBeInstanceOf(ObjcHookNormalizer);
    expect(kinds[0].createManager(agent)).toBeInstanceOf(ObjcHookManager);
    expect(kinds[0].describeTarget({ objcClass: "NSURL", method: "-initWithString:" })).toBe("-[NSURL initWithString:]");
    expect(kinds[0].describeLookup({ objcClass: "NSURL*" })).toBe("Objective-C class matching 'NSURL*'");

    expect(kinds[1].normalizer).toBeInstanceOf(SwiftHookNormalizer);
    expect(kinds[1].createManager(agent)).toBeInstanceOf(SwiftHookManager);
    expect(kinds[1].describeTarget({ swiftType: "MastgTest", swiftKind: "struct", method: "passString" })).toBe("MastgTest.passString");
    expect(kinds[1].describeLookup({ swiftType: "Mastg*", swiftKind: "struct", method: "passString" })).toBe("Swift struct matching 'Mastg*'");

    expect(kinds[2].normalizer).toBeInstanceOf(NativeHookNormalizer);
    expect(kinds[2].createManager(agent)).toBeInstanceOf(NativeHookManager);
  });

  it("warns once per setting, kind and file and resets javaStackTrace and early on Objective-C and Swift hooks", () => {
    const [objcKind, swiftKind] = iosHookKinds();
    const unsupportedConfig: InputFrookyConfig = {
      hookSettings: { javaStackTrace: true, early: true, nativeStackTrace: true },
      hookCollections: [
        { objcClass: "NSURL", hooks: ["-initWithString:", "+URLWithString:"] },
        { swiftStruct: "MastgTest", hooks: ["passString", "passBool"] },
      ],
    };
    const mergedSettings: FrookySettings = {
      hookSettings: { ...DEFAULT_HOOK_SETTINGS, ...unsupportedConfig.hookSettings },
      decoderSettings: { ...DEFAULT_BASE_DECODER_SETTINGS },
    };

    const objcHooks = normalizeKindHooks(objcKind, unsupportedConfig, mergedSettings, "ios.yaml");
    const swiftHooks = normalizeKindHooks(swiftKind, unsupportedConfig, mergedSettings, "ios.yaml");

    expect(objcHooks.map((hook) => hook.hookSettings)).toEqual([
      { ...DEFAULT_HOOK_SETTINGS, nativeStackTrace: true },
      { ...DEFAULT_HOOK_SETTINGS, nativeStackTrace: true },
    ]);
    expect(swiftHooks.map((hook) => hook.hookSettings)).toEqual([
      { ...DEFAULT_HOOK_SETTINGS, nativeStackTrace: true },
      { ...DEFAULT_HOOK_SETTINGS, nativeStackTrace: true },
    ]);
    expect(warnSpy.mock.calls.map((call) => String(call[0]))).toEqual([
      "Ignoring 'javaStackTrace: true' on Objective-C hooks of ios.yaml: iOS has no Java runtime",
      "Ignoring 'early: true' on Objective-C hooks of ios.yaml: only native hooks on Android wait for targetReady",
      "Ignoring 'javaStackTrace: true' on Swift hooks of ios.yaml: iOS has no Java runtime",
      "Ignoring 'early: true' on Swift hooks of ios.yaml: only native hooks on Android wait for targetReady",
    ]);
  });
});

describe("ObjcHookNormalizer", () => {
  const normalizer = new ObjcHookNormalizer();

  it("takes only the Objective-C collections, in their order", () => {
    expect(normalizer.getPlatformHookCollections(config).map((collection) => collection.objcClass)).toEqual(["NSURL", "NSUserDefaults"]);
  });

  it("normalizes each hook with the settings of its collection over the config's", () => {
    const hooks = normalizer.normalizeHooks(config, settings);

    expect(hooks.map((hook) => [hook.objcClass, hook.method, hook.hookSettings.nativeStackTrace])).toEqual([
      ["NSURL", "-initWithString:", true],
      ["NSUserDefaults", "-setObject:forKey:", DEFAULT_HOOK_SETTINGS.nativeStackTrace],
    ]);
  });
});

describe("SwiftHookNormalizer", () => {
  const normalizer = new SwiftHookNormalizer();

  it("takes only the Swift collections of classes, structs and enums, in their order", () => {
    expect(normalizer.getPlatformHookCollections(config)).toHaveLength(3);
  });

  it("normalizes each hook with the kind of its type and the settings of its collection over the config's", () => {
    const hooks = normalizer.normalizeHooks(config, settings);

    expect(hooks.map((hook) => [hook.swiftKind, hook.swiftType, hook.method, hook.decoderSettings.maxItems])).toEqual([
      ["class", "MastgSwiftService", "greet", DEFAULT_BASE_DECODER_SETTINGS.maxItems],
      ["struct", "MastgTest", "passString", 5],
      ["enum", "MastgDirection", "named(_:)", DEFAULT_BASE_DECODER_SETTINGS.maxItems],
    ]);
  });
});
