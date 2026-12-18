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

    it("normalizes the params and returns of each overload with the merged settings", () => {
      const hook = normalizeSwiftHook(
        type,
        {
          method: "format(_:)",
          overloads: [
            { params: [{ type: "Int", name: "value", argFilter: { min: 101 } }] },
            { params: [["String", "text"]], returns: { maxItems: 5 } },
          ],
          hookSettings: { nativeStackTrace: true },
        },
        hookSettings,
        decoderSettings,
      );

      expect(hook.hookSettings.nativeStackTrace).toBe(true);
      expect(hook.overloads!.map((overload) => overload.params.map((param) => [param.type, param.name]))).toEqual([
        [["Int", "value"]],
        [["String", "text"]],
      ]);
      expect(hook.overloads![0].params[0].settings.argFilter).toEqual({ min: 101 });
      expect(hook.overloads![1].returns).toEqual({ ...decoderSettings, maxItems: 5 });
    });

    it("hooks every overload without `overloads`", () => {
      expect(normalizeSwiftHook(type, { method: "format(_:)" }, hookSettings, decoderSettings)).not.toHaveProperty("overloads");
    });

    it("leaves the name and direction of a param to the method's symbol unless they are declared", () => {
      const hook = normalizeSwiftHook(
        type,
        {
          method: "authenticate(user:password:)",
          overloads: [{ params: ["String", { type: "String", name: "secret", maxItems: 3 }, ["Int", { direction: "out" }]] }],
        },
        hookSettings,
        decoderSettings,
      );

      expect(hook.overloads![0].params).toEqual([
        { type: "String", settings: decoderSettings },
        { type: "String", name: "secret", settings: { ...decoderSettings, maxItems: 3 } },
        { type: "Int", direction: "out", settings: decoderSettings },
      ]);
    });
  });
});
