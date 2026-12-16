import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../defaultValues";
import { describeSwiftTarget, isSwiftHookCollection, normalizeSwiftHook, swiftTypeOf } from "./inputSwiftHookCollection";

describe("inputSwiftHookCollection", () => {
  describe("isSwiftHookCollection()", () => {
    it("is true for the class, struct and enum collections only", () => {
      expect(isSwiftHookCollection({ swiftClass: "MyApp.LoginViewModel", hooks: [] })).toBe(true);
      expect(isSwiftHookCollection({ swiftStruct: "MastgTest", hooks: [] })).toBe(true);
      expect(isSwiftHookCollection({ swiftEnum: "MyApp.Direction", hooks: [] })).toBe(true);
      expect(isSwiftHookCollection({ objcClass: "NSString", hooks: [] })).toBe(false);
    });
  });

  describe("swiftTypeOf()", () => {
    it("takes the kind from the collection's key", () => {
      expect(swiftTypeOf({ swiftClass: "MyApp.LoginViewModel", hooks: [] })).toEqual({ kind: "class", name: "MyApp.LoginViewModel" });
      expect(swiftTypeOf({ swiftStruct: "MastgTest", hooks: [] })).toEqual({ kind: "struct", name: "MastgTest" });
      expect(swiftTypeOf({ swiftEnum: "Direction", hooks: [] })).toEqual({ kind: "enum", name: "Direction" });
    });
  });

  describe("describeSwiftTarget()", () => {
    it("joins the type and the method", () => {
      expect(describeSwiftTarget("MyApp.LoginViewModel", "authenticate(user:password:)")).toBe("MyApp.LoginViewModel.authenticate(user:password:)");
    });
  });

  describe("normalizeSwiftHook()", () => {
    const type = { kind: "struct" as const, name: "MastgTest" };
    const hookSettings = { ...DEFAULT_HOOK_SETTINGS };
    const decoderSettings = { ...DEFAULT_BASE_DECODER_SETTINGS };

    it("keeps the type and its kind on every hook", () => {
      expect(normalizeSwiftHook(type, "passString(_:)", hookSettings, decoderSettings)).toEqual({
        swiftType: "MastgTest",
        swiftKind: "struct",
        method: "passString(_:)",
        hookSettings,
        decoderSettings,
      });
    });

    it("writes a mangled symbol without its Mach-O `_` prefix", () => {
      const prefixed = normalizeSwiftHook(type, "_$s10MASTestApp9MastgTestV10passStringyS2SFZ", hookSettings, decoderSettings);

      expect(prefixed.method).toBe("$s10MASTestApp9MastgTestV10passStringyS2SFZ");
    });

    it("merges the settings of the short form with settings", () => {
      const hook = normalizeSwiftHook(type, ["passString", { decoder: "string" }], hookSettings, decoderSettings);

      expect(hook.decoderSettings).toEqual({ ...decoderSettings, decoder: "string" });
    });

    it("normalizes the params of the expanded form with the merged settings", () => {
      const hook = normalizeSwiftHook(
        type,
        { method: "passInt64(_:)", params: [{ type: "Int64", name: "value", argFilter: ["> 100"] }], hookSettings: { nativeStackTrace: true } },
        hookSettings,
        decoderSettings,
      );

      expect(hook.hookSettings.nativeStackTrace).toBe(true);
      expect([hook.params![0].type, hook.params![0].name]).toEqual(["Int64", "value"]);
      expect(hook.params![0].settings.argFilter).toEqual(["> 100"]);
    });

    it("leaves the type, name and direction of a param to the method's symbol unless they are declared", () => {
      const hook = normalizeSwiftHook(
        type,
        { method: "authenticate(user:password:)", params: [{}, { name: "secret", maxItems: 3 }, ["Int", { direction: "out" }]] },
        hookSettings,
        decoderSettings,
      );

      expect(hook.params).toEqual([
        { settings: decoderSettings },
        { name: "secret", settings: { ...decoderSettings, maxItems: 3 } },
        { type: "Int", direction: "out", settings: decoderSettings },
      ]);
    });
  });
});
