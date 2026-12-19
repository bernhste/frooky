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
    const settings = { hookSettings, decoderSettings };

    it("keeps the type and its kind on every hook", () => {
      expect(normalizeSwiftHook(type, "passString(_:)", settings)).toEqual({
        swiftType: "MastgTest",
        swiftKind: "struct",
        method: "passString(_:)",
        hookSettings,
        decoderSettings,
      });
    });

    it("writes a mangled symbol without its Mach-O `_` prefix", () => {
      const prefixed = normalizeSwiftHook(type, "_$s10MASTestApp9MastgTestV10passStringyS2SFZ", settings);

      expect(prefixed.method).toBe("$s10MASTestApp9MastgTestV10passStringyS2SFZ");
    });

    it("merges the settings of the short form with settings", () => {
      const hook = normalizeSwiftHook(type, ["passString", { byteFormat: "hex" }], settings);

      expect(hook.decoderSettings).toEqual({ ...decoderSettings, byteFormat: "hex" });
    });

    it("normalizes the params and returns with the merged settings", () => {
      const hook = normalizeSwiftHook(
        type,
        {
          method: "format(_:)",
          params: [{ type: "Int", name: "value", settings: { argFilter: { min: 101 } } }],
          returns: { maxItems: 5 },
          settings: { nativeStackTrace: true, maxDepth: 4 },
        },
        settings,
      );

      expect(hook.hookSettings.nativeStackTrace).toBe(true);
      expect(hook.params).toEqual([{ type: "Int", name: "value", settings: { ...decoderSettings, maxDepth: 4, argFilter: { min: 101 } } }]);
      expect(hook.returns).toEqual({ ...decoderSettings, maxDepth: 4, maxItems: 5 });
    });

    it("hooks every overload without `params`", () => {
      expect(normalizeSwiftHook(type, { method: "format(_:)" }, settings)).not.toHaveProperty("params");
    });

    it("leaves the name and direction of a param to the method's symbol unless they are declared", () => {
      const hook = normalizeSwiftHook(
        type,
        {
          method: "authenticate(user:password:)",
          params: ["String", { type: "String", name: "secret", settings: { maxItems: 3 } }, ["Int", { direction: "out" }]],
        },
        settings,
      );

      expect(hook.params).toEqual([
        { type: "String", settings: decoderSettings },
        { type: "String", name: "secret", settings: { ...decoderSettings, maxItems: 3 } },
        { type: "Int", direction: "out", settings: decoderSettings },
      ]);
    });
  });
});
