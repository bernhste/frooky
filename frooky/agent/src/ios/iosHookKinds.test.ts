import { FrookyAgent } from "../FrookyAgent";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../shared/defaultValues";
import { InputFrookyConfig } from "../shared/frookyConfig";
import { FrookySettings } from "../shared/frookySettings";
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
  it("has Objective-C and Swift hooks, each with its normalizer and hook manager", () => {
    const kinds = iosHookKinds();
    const agent = {} as FrookyAgent;

    expect(kinds.map(({ kind, label }) => [kind, label])).toEqual([
      ["objc", "Objective-C hook"],
      ["swift", "Swift hook"],
    ]);
    expect(kinds[0].normalizer instanceof ObjcHookNormalizer).toBe(true);
    expect(kinds[0].createManager(agent) instanceof ObjcHookManager).toBe(true);
    expect(kinds[1].normalizer instanceof SwiftHookNormalizer).toBe(true);
    expect(kinds[1].createManager(agent) instanceof SwiftHookManager).toBe(true);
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
    expect(normalizer.getPlatformHookCollections(config).length).toBe(3);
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
