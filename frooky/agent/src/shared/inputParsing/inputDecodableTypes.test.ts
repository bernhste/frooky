import { DEFAULT_DECODER_SETTINGS } from "../defaultValues";
import { normalizeInputMethodReturn, normalizeInputParams, normalizeInputReturn } from "./inputDecodableTypes";
import type { InputParamSettings } from "./inputSettings";
import { decoderArgsOf } from "../decoders/decoderArgs";

describe("inputDecodableTypes", () => {
  describe("normalizeInputParams(), param formats", () => {
    const inlineSettings: InputParamSettings = { direction: "out", maxDepth: 10, maxItems: 10 };
    const expectedSettings = { maxDepth: 10, maxItems: 10, maxLength: 1000, byteFormat: "auto" as const };

    it("should normalize a valid string to Param", () => {
      expect(normalizeInputParams(["testParam"])[0]).toEqual({ type: "testParam", direction: "in", settings: DEFAULT_DECODER_SETTINGS });
    });

    it("should normalize [string, string] to a valid Param", () => {
      expect(normalizeInputParams([["testParam", "paramName"]])[0]).toEqual({
        type: "testParam",
        name: "paramName",
        direction: "in",
        settings: DEFAULT_DECODER_SETTINGS,
      });
    });

    it("should normalize a valid [string, InputParamSettings] to Param", () => {
      expect(normalizeInputParams([["testParam", inlineSettings]])[0]).toEqual({
        type: "testParam",
        direction: "out",
        settings: expectedSettings,
      });
    });

    it("should normalize to a valid [string, string, InputParamSettings] to Param", () => {
      expect(normalizeInputParams([["testParam", "paramName", inlineSettings]])[0]).toEqual({
        type: "testParam",
        name: "paramName",
        direction: "out",
        settings: expectedSettings,
      });
    });

    it("should normalize an object with its settings to a Param", () => {
      expect(normalizeInputParams([{ type: "testParam", name: "paramName", settings: inlineSettings }])[0]).toEqual({
        type: "testParam",
        name: "paramName",
        direction: "out",
        settings: expectedSettings,
      });
    });

    it("should complete an object with only type and name", () => {
      const input = { type: "java.lang.String", name: "action" };
      expect(normalizeInputParams([input])[0]).toEqual({
        type: "java.lang.String",
        name: "action",
        direction: "in",
        settings: DEFAULT_DECODER_SETTINGS,
      });
    });
  });

  describe("normalizeInputParams(), settings precedence", () => {
    // the merged file, group and hook level settings
    const outerSettings = { ...DEFAULT_DECODER_SETTINGS, maxDepth: 30, maxItems: 30 };

    it("uses the outer settings for the forms without own settings", () => {
      const params = normalizeInputParams(["int", ["int", "n"]], outerSettings);
      for (const param of params) expect(param.settings).toEqual(outerSettings);
    });

    it("lets the param's own settings override the outer ones field by field, in every form", () => {
      const params = normalizeInputParams(
        [["int", { maxItems: 5 }], ["int", "n", { maxItems: 5 }], { type: "int", settings: { maxItems: 5 } }],
        outerSettings,
      );
      for (const param of params) expect(param.settings).toEqual({ ...outerSettings, maxItems: 5 });
    });

    it("preserves the slice", () => {
      const params = normalizeInputParams([
        ["[B", "key", { slice: { offset: "offset", length: 16 } }],
        ["int", "offset"],
        ["void *", "buf", { direction: "out", slice: { length: "$ret" } }],
      ]);
      expect(decoderArgsOf(params[0].settings)).toEqual({ offset: "offset", length: 16 });
      expect(decoderArgsOf(params[2].settings)).toEqual({ length: "$ret" });
    });
  });

  describe("normalizeInputReturn()", () => {
    it("should normalize a valid string to a RetType", () => {
      expect(normalizeInputReturn("int")).toEqual({ type: "int", settings: DEFAULT_DECODER_SETTINGS });
    });

    it("should normalize a valid [string, Partial<DecoderSettings>] to a RetType", () => {
      expect(normalizeInputReturn(["android.database.sqlite.SQLiteCursor", { maxItems: 10 }])).toEqual({
        type: "android.database.sqlite.SQLiteCursor",
        settings: { ...DEFAULT_DECODER_SETTINGS, maxItems: 10 },
      });
    });

    it("takes a name in the same forms as a parameter, and settings also in the long form", () => {
      const named = { type: "int", name: "result", settings: DEFAULT_DECODER_SETTINGS };
      const withSettings = { ...named, settings: { ...DEFAULT_DECODER_SETTINGS, maxItems: 30 } };
      expect([["int", "result"] as [string, string], { type: "int", name: "result" }].map((input) => normalizeInputReturn(input))).toEqual([
        named,
        named,
      ]);
      expect(normalizeInputReturn(["int", "result", { maxItems: 30 }])).toEqual(withSettings);
      expect(normalizeInputReturn({ type: "int", name: "result", settings: { maxItems: 30 } })).toEqual(withSettings);
    });

    it("keeps errno apart from the decoder settings", () => {
      expect(normalizeInputReturn(["int", { decoder: "fd", errno: true }])).toEqual({
        type: "int",
        errno: true,
        settings: { ...DEFAULT_DECODER_SETTINGS, decoder: "fd" },
      });
      expect(normalizeInputReturn({ type: "int", settings: { errno: false } })).toEqual({ type: "int", settings: DEFAULT_DECODER_SETTINGS });
    });
  });

  describe("normalizeInputMethodReturn()", () => {
    it("normalizes the settings alone and the long form with them alike", () => {
      const expected = { ...DEFAULT_DECODER_SETTINGS, maxItems: 10 };
      expect(normalizeInputMethodReturn({ maxItems: 10 })).toEqual(expected);
      expect(normalizeInputMethodReturn({ settings: { maxItems: 10 } })).toEqual(expected);
    });

    it("merges a bare decoder settings object on top of the given base settings", () => {
      expect(normalizeInputMethodReturn({ maxItems: 10 }, { ...DEFAULT_DECODER_SETTINGS, maxDepth: 30 })).toEqual({
        ...DEFAULT_DECODER_SETTINGS,
        maxDepth: 30,
        maxItems: 10,
      });
    });
  });
});
