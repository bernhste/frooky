import { DEFAULT_DECODER_SETTINGS } from "../shared/defaultValues";
import { DecoderSettings } from "../shared/frookySettings";
import { cEnumConstants } from "./cEnums";
import { IosNativeDecoderResolver } from "./iosNativeDecoderResolver";
import { ObjcDecoderResolver } from "./objc/decoders/objcDecoderResolver";
import { decodeImportedCMemory } from "./swift/swiftBridgeWorkarounds";
import { SwiftDecoderResolver } from "./swift/decoders/swiftDecoderResolver";

const withSettings = (settings: Partial<DecoderSettings>): DecoderSettings => ({ ...DEFAULT_DECODER_SETTINGS, ...settings });
const CACHE_POLICY = "NSURLRequestReloadIgnoringLocalCacheData";
const BIOMETRICS = "LAPolicyDeviceOwnerAuthenticationWithBiometrics";

describe("C enums of the iOS SDK", () => {
  it("have the names and values of the SDK's headers", () => {
    expect(cEnumConstants("LAPolicy")).toMatchObject({ [BIOMETRICS]: 1, LAPolicyDeviceOwnerAuthentication: 2 });
    expect(cEnumConstants("NSComparisonResult")).toEqual({ NSOrderedAscending: -1, NSOrderedSame: 0, NSOrderedDescending: 1 });
    expect(cEnumConstants("SecAccessControlCreateFlags")).toMatchObject({ kSecAccessControlUserPresence: 1, kSecAccessControlDevicePasscode: 16 });
  });

  it("are found by their names in Swift too, and only by whole names", () => {
    expect(cEnumConstants("URLRequest.CachePolicy")).toEqual(cEnumConstants("NSURLRequestCachePolicy"));
    expect(cEnumConstants("UIView.AnimationCurve")).toEqual(cEnumConstants("UIViewAnimationCurve"));
    expect(["LAPolic", "Policy", "kABAuthorizationStatus", "Missing.Enum"].map(cEnumConstants)).toEqual([undefined, undefined, undefined, undefined]);
  });

  it("name the value of an integer by `enum`, in every kind of iOS hook", () => {
    const settings = withSettings({ decoder: "constant", decoderOptions: { enum: "LAPolicy" } });
    const flags = withSettings({ decoder: "bitmask", decoderOptions: { enum: "NSDataWritingOptions" } });

    expect(IosNativeDecoderResolver.resolveDecoder({ type: "long", settings }).decode(ptr(1)).value).toBe(BIOMETRICS);
    expect(ObjcDecoderResolver.resolveDecoder({ type: "NSInteger", settings }).decode(ptr(1)).value).toBe(BIOMETRICS);
    expect(SwiftDecoderResolver.resolveDecoder({ type: "Swift.Int", settings }).decode(int64(1)).value).toBe(BIOMETRICS);
    expect(ObjcDecoderResolver.resolveDecoder({ type: "NSUInteger", settings: flags }).decode(ptr(3)).value).toEqual([
      "NSDataWritingAtomic",
      "NSDataWritingWithoutOverwriting",
    ]);
    expect(ObjcDecoderResolver.resolveDecoder({ type: "NSInteger", settings }).decode(ptr(99)).value).toBe("99");
  });

  it("name a value of the enum's own type without `enum`", () => {
    const settings = withSettings({ decoder: "constant" });
    const cachePolicy = decodeImportedCMemory("uint64", Memory.alloc(8).writeU64(1));

    expect(ObjcDecoderResolver.resolveDecoder({ type: "LAPolicy", name: "policy", settings }).decode(ptr(1))).toEqual({
      type: "LAPolicy",
      name: "policy",
      value: BIOMETRICS,
    });
    for (const type of ["__C.NSURLRequestCachePolicy", "Swift.Optional<__C.NSURLRequestCachePolicy>"]) {
      expect(SwiftDecoderResolver.resolveDecoder({ type, settings }).decode(cachePolicy as never).value).toBe(CACHE_POLICY);
    }
  });

  it("read a declared enum at the size of its C type", () => {
    const value = ObjcDecoderResolver.resolveDecoder({ type: "NSDataWritingOptions", settings: DEFAULT_DECODER_SETTINGS }).decode(ptr("0x100000001"));
    expect(value.value).toBe("4294967297");
    const error = withSettings({ decoder: "constant" });
    expect(ObjcDecoderResolver.resolveDecoder({ type: "LAError", settings: error }).decode(ptr("0xfffffffffffffffe")).value).toBe(
      "LAErrorUserCancel",
    );
  });

  it("don't stand for a type or a name that is no enum, which the error says", () => {
    const resolve = (type: string, settings: Partial<DecoderSettings>) => () =>
      ObjcDecoderResolver.resolveDecoder({ type, settings: withSettings({ decoder: "constant", ...settings }) });
    expect(resolve("NSInteger", {})).toThrow(
      "'NSInteger' is no C enum of the iOS SDK. Name the one the value is of, e.g. { constant: { enum: LAPolicy } }",
    );
    expect(resolve("NSInteger", { decoderOptions: { enum: "LAPolicies" } })).toThrow("frooky doesn't know the enum 'LAPolicies'");
    expect(resolve("NSInteger", { decoderOptions: { constants: { ONE: 1 } } })).not.toThrow();
  });
});
