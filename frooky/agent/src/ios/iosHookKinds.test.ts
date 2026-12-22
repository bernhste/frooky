import type { AgentContext } from "../shared/hook/agentContext";
import { NativeHookManager } from "../native/hook/nativeHookManager";
import { resolveNamedTypes } from "../native/nativeTypes";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../shared/defaultValues";
import type { InputFrookyConfig } from "../shared/frookyConfig";
import type { FrookySettings } from "../shared/frookySettings";
import type { NativeHookDeclaration, ObjcHookDeclaration, SwiftHookDeclaration } from "../shared/hook/hookDeclaration";
import { normalizeKindHooks } from "../shared/hook/hookKind";
import { logger } from "../shared/logger";
import { iosHookKinds } from "./iosHookKinds";
import { IosNativeDecoderResolver } from "./iosNativeDecoderResolver";
import type { InputNativeHook } from "../shared/inputParsing/inputNativeHookCollection";
import { mergeSettings } from "../shared/inputParsing/inputSettings";
import { ObjcHookManager } from "./objc/hook/objcHookManager";
import { SwiftHookManager } from "./swift/hook/swiftHookManager";

const settings: FrookySettings = { hookSettings: { ...DEFAULT_HOOK_SETTINGS }, decoderSettings: { ...DEFAULT_BASE_DECODER_SETTINGS } };

const config = {
  hookCollections: [
    { objcClass: "NSURL", hooks: ["-initWithString:"], settings: { nativeStackTrace: true } },
    { module: "libsystem_c.dylib", hooks: ["atoi"] },
    { swiftClass: "MastgSwiftService", hooks: ["greet"] },
    { swiftStruct: "MastgTest", hooks: ["passString"], settings: { maxItems: 5 } },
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
    const agent = {} as AgentContext;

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

  it("resets javaStackTrace and installEarly on Objective-C and Swift hooks without a warning", () => {
    const [objcKind, swiftKind] = iosHookKinds();
    const unsupportedConfig: InputFrookyConfig = {
      settings: { javaStackTrace: true, installEarly: true, nativeStackTrace: true },
      hookCollections: [
        { objcClass: "NSURL", hooks: ["-initWithString:", "+URLWithString:"] },
        { swiftStruct: "MastgTest", hooks: ["passString", "passBool"] },
      ],
    };
    const mergedSettings = mergeSettings(settings, unsupportedConfig.settings);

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
    expect(warnSpy).not.toHaveBeenCalled();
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

describe("native hooks of iOS", () => {
  const nativeKind = iosHookKinds().find(({ kind }) => kind === "native")!;
  const normalize = (hook: InputNativeHook): NativeHookDeclaration[] =>
    normalizeKindHooks(nativeKind, { hookCollections: [{ module: "Security", hooks: [hook] }] }, settings);

  it("read a value declared as an enum of Apple's at its size and show its type", () => {
    const accessControl = { decoder: { bitmask: { kSecAccessControlBiometryAny: 2, kSecAccessControlPrivateKeyUsage: 0x40000000 } } };
    const [{ params, returns }] = normalize({
      symbol: "SecAccessControlCreateWithFlags",
      params: [["SecAccessControlCreateFlags", "flags", accessControl], "SecTrustResultType"],
      returns: ["CFComparisonResult", { decoder: { constant: { kCFCompareLessThan: -1 } } }],
    });
    const resolver = resolveNamedTypes(IosNativeDecoderResolver);

    expect(params!.map(({ cType }) => cType)).toEqual(["uint64", "uint32"]);
    expect(resolver.resolveDecoder(params![0]).decode(ptr(0x40000002))).toEqual({
      type: "SecAccessControlCreateFlags",
      name: "flags",
      value: ["kSecAccessControlBiometryAny", "kSecAccessControlPrivateKeyUsage"],
    });
    expect(resolver.resolveDecoder(returns!).decode(ptr(-1)).value).toBe("kCFCompareLessThan");
  });

  it("still don't know the size of any other name", () => {
    expect(normalize({ symbol: "f", params: ["MyAppMode"] })).toEqual([]);
  });
});
