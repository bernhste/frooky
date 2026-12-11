import { FrookyAgent } from "../FrookyAgent";
import { NativeHookManager } from "../native/hook/nativeHookManager";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../shared/defaultValues";
import { InputFrookyConfig } from "../shared/frookyConfig";
import { FrookySettings } from "../shared/frookySettings";
import { ObjcHookDeclaration, SwiftHookDeclaration } from "../shared/hook/hookDeclaration";
import { normalizeKindHooks } from "../shared/hook/hookKind";
import { logger } from "../shared/logger";
import { iosHookKinds } from "./iosHookKinds";
import { ObjcHookManager } from "./objc/hook/objcHookManager";
import { SwiftHookManager } from "./swift/hook/swiftHookManager";

const settings: FrookySettings = { hookSettings: { ...DEFAULT_HOOK_SETTINGS }, decoderSettings: { ...DEFAULT_BASE_DECODER_SETTINGS } };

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

  it("has Objective-C, Swift and native hooks, each with its manager and descriptions", () => {
    const kinds = iosHookKinds();
    const agent = {} as FrookyAgent;

    expect(kinds.map(({ kind, name, hooksMethods }) => [kind, name, hooksMethods])).toEqual([
      ["objc", "Objective-C", true],
      ["swift", "Swift", true],
      ["native", "native", false],
    ]);
    expect(kinds[0].createManager(agent)).toBeInstanceOf(ObjcHookManager);
    expect(kinds[0].describeTarget({ objcClass: "NSURL", method: "-initWithString:" })).toBe("-[NSURL initWithString:]");
    expect(kinds[0].describeLookup({ objcClass: "NSURL*" })).toBe("Objective-C class matching 'NSURL*'");

    expect(kinds[1].createManager(agent)).toBeInstanceOf(SwiftHookManager);
    expect(kinds[1].describeTarget({ swiftType: "MastgTest", swiftKind: "struct", method: "passString" })).toBe("MastgTest.passString");
    expect(kinds[1].describeLookup({ swiftType: "Mastg*", swiftKind: "struct", method: "passString" })).toBe("Swift struct matching 'Mastg*'");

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

    const objcHooks = normalizeKindHooks<ObjcHookDeclaration, any>(objcKind, unsupportedConfig, mergedSettings, "ios.yaml");
    const swiftHooks = normalizeKindHooks<SwiftHookDeclaration, any>(swiftKind, unsupportedConfig, mergedSettings, "ios.yaml");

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

  it("normalizes Objective-C collections in order with collection settings over file settings", () => {
    const [objcKind] = iosHookKinds();
    const hooks = normalizeKindHooks<ObjcHookDeclaration, any>(objcKind, config, settings, "ios.yaml");

    expect(hooks.map((hook) => [hook.objcClass, hook.method, hook.hookSettings.nativeStackTrace])).toEqual([
      ["NSURL", "-initWithString:", true],
      ["NSUserDefaults", "-setObject:forKey:", DEFAULT_HOOK_SETTINGS.nativeStackTrace],
    ]);
  });

  it("normalizes Swift class, struct and enum collections in order with collection settings over file settings", () => {
    const [, swiftKind] = iosHookKinds();
    const hooks = normalizeKindHooks<SwiftHookDeclaration, any>(swiftKind, config, settings, "ios.yaml");

    expect(hooks.map((hook) => [hook.swiftKind, hook.swiftType, hook.method, hook.decoderSettings.maxItems])).toEqual([
      ["class", "MastgSwiftService", "greet", DEFAULT_BASE_DECODER_SETTINGS.maxItems],
      ["struct", "MastgTest", "passString", 5],
      ["enum", "MastgDirection", "named(_:)", DEFAULT_BASE_DECODER_SETTINGS.maxItems],
    ]);
  });
});
