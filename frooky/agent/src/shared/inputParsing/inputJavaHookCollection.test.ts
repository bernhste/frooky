import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_DECODER_SETTINGS, DEFAULT_FROOKY_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../defaultValues";
import type { CallerFilter, DecoderSettings, FrookySettings } from "../frookySettings";
import { normalizeInputParams } from "./inputDecodableTypes";
import type { InputJavaHookCollection } from "./inputJavaHookCollection";
import { isJavaHookCollection, normalizeJavaHook } from "./inputJavaHookCollection";
import { mergeSettings } from "./inputSettings";

describe("inputJavaHookCollection", () => {
  describe("isJavaHookCollection()", () => {
    it("returns true for a valid InputJavaHookCollection", () => {
      const javaHookCollection: InputJavaHookCollection = { javaClass: "com.example.Foo", hooks: [] };
      expect(isJavaHookCollection(javaHookCollection)).toBeTruthy();
    });

    it("returns false for an objc hook collection (no javaClass property)", () => {
      expect(isJavaHookCollection({ type: "objc", objcClass: "NSString", hooks: [] })).toBeFalsy();
    });

    it("returns false for a native hook collection (no javaClass property)", () => {
      expect(isJavaHookCollection({ module: "libc.so", hooks: [] })).toBeFalsy();
    });

    it("returns true when javaClass is the only property present", () => {
      expect(isJavaHookCollection({ javaClass: "com.example.Foo" })).toBeTruthy();
    });

    it("returns true even when javaClass is an empty string, since only key presence is checked", () => {
      expect(isJavaHookCollection({ javaClass: "" })).toBeTruthy();
    });

    it("returns false for an empty object", () => {
      expect(isJavaHookCollection({})).toBeFalsy();
    });
  });

  describe("mergeSettings()", () => {
    it("keeps the inherited settings without own ones", () => {
      expect(mergeSettings(DEFAULT_FROOKY_SETTINGS)).toEqual(DEFAULT_FROOKY_SETTINGS);
      expect(mergeSettings(DEFAULT_FROOKY_SETTINGS, {})).toEqual(DEFAULT_FROOKY_SETTINGS);
    });

    it("overrides the inherited settings with the own ones", () => {
      const inherited: FrookySettings = {
        hookSettings: { ...DEFAULT_HOOK_SETTINGS, maxStackFrames: 5, callerFilter: { startsWith: "file" } },
        decoderSettings: { ...DEFAULT_BASE_DECODER_SETTINGS, maxDepth: 42, maxItems: 25 },
      };

      expect(mergeSettings(inherited, { maxStackFrames: 99, maxDepth: 7 })).toEqual({
        hookSettings: { ...DEFAULT_HOOK_SETTINGS, maxStackFrames: 99, callerFilter: { startsWith: "file" } },
        decoderSettings: { ...DEFAULT_BASE_DECODER_SETTINGS, maxDepth: 7, maxItems: 25 },
      });
    });

    it("removes an inherited callerFilter with null", () => {
      const inherited = mergeSettings(DEFAULT_FROOKY_SETTINGS, { callerFilter: { startsWith: "file" } });

      expect(mergeSettings(inherited, { callerFilter: null }).hookSettings.callerFilter).toBeNull();
    });
  });

  describe("normalizeJavaHook()", () => {
    const hookSettings = { ...DEFAULT_HOOK_SETTINGS };
    const decoderSettings = { ...DEFAULT_BASE_DECODER_SETTINGS };
    const settings: FrookySettings = { hookSettings, decoderSettings };

    it("normalizes a plain method name string into a full JavaHookDeclaration", () => {
      expect(normalizeJavaHook("com.example.Foo", "bar", settings)).toEqual({
        javaClass: "com.example.Foo",
        method: "bar",
        hookSettings,
        decoderSettings,
      });
    });

    it("normalizes Java and Frida syntax to the same types and callerFilter", () => {
      const normalize = (types: string[], callerFilter: CallerFilter) =>
        normalizeJavaHook("a.Foo", { method: "bar", params: types }, { hookSettings: { ...hookSettings, callerFilter }, decoderSettings });

      const java = normalize(["byte[]", "int[][]", "java.lang.String..."], { matches: "a.Outer$Inner|a.Api.$init" });
      const frida = normalize(["[B", "[[I", "[Ljava.lang.String;"], { matches: "a.Outer\\$Inner|a.Api.<init>" });

      expect(java.hookSettings).toEqual(frida.hookSettings);
      expect(java.params!.map(({ type }) => type)).toEqual(["[B", "[[I", "[Ljava.lang.String;"]);
      expect(frida.params!.map(({ type }) => type)).toEqual(["[B", "[[I", "[Ljava.lang.String;"]);
    });

    it("keeps classLoader when set and omits it when undefined", () => {
      expect(normalizeJavaHook("com.example.Foo", "bar", settings, "com.example.Loader").classLoader).toBe("com.example.Loader");
      expect("classLoader" in normalizeJavaHook("com.example.Foo", "bar", settings)).toBe(false);
    });

    it("normalizes a [method, settings] tuple, merging its settings on top of the collection's", () => {
      // @ts-expect-error A decoder is rejected on a hook at compile time.
      const _hookDecoder: InputJavaHookCollection = { javaClass: "com.example.Foo", hooks: [["bar", { decoder: "string" }]] };
      // @ts-expect-error Native-only decoders are rejected on Java values at compile time.
      const _nativeDecoder: InputJavaHookCollection = { javaClass: "com.example.Foo", hooks: [{ method: "bar", returns: { decoder: "fd" } }] };
      void _hookDecoder;
      void _nativeDecoder;
      const hook = normalizeJavaHook("com.example.Foo", ["bar", { byteFormat: "hex", javaStackTrace: true }], {
        hookSettings,
        decoderSettings: { ...decoderSettings, maxDepth: 30 },
      });

      expect(hook).toEqual({
        javaClass: "com.example.Foo",
        method: "bar",
        hookSettings: { ...hookSettings, javaStackTrace: true },
        decoderSettings: { ...decoderSettings, maxDepth: 30, byteFormat: "hex" },
      });
    });

    it("merges the hook's own partial settings on top of the collection's", () => {
      const hook = normalizeJavaHook(
        "com.example.Foo",
        { method: "bar", settings: { maxStackFrames: 40, maxDepth: 40 } },
        {
          hookSettings: { ...hookSettings, maxStackFrames: 30, callerFilter: { startsWith: "collection" } },
          decoderSettings: { ...decoderSettings, maxDepth: 30, maxItems: 30 },
        },
      );

      expect(hook.hookSettings).toEqual({ ...hookSettings, maxStackFrames: 40, callerFilter: { matches: "^collection" } });
      expect(hook.decoderSettings).toEqual({ ...decoderSettings, maxDepth: 40, maxItems: 30 });
    });

    it("normalizes params and returns using the hook's merged settings, leaving omitted ones undefined", () => {
      const inherited = { hookSettings, decoderSettings: { ...decoderSettings, maxItems: 20 } };
      const expectedSettings = { ...DEFAULT_DECODER_SETTINGS, maxDepth: 40, maxItems: 20 };

      const declared = normalizeJavaHook(
        "com.example.Foo",
        { method: "bar", settings: { maxDepth: 40 }, params: ["int", "java.lang.String"], returns: { decoder: "hashCode" } },
        inherited,
      );
      const onlyReturns = normalizeJavaHook("com.example.Foo", { method: "bar", returns: { decoder: "hex" } }, inherited);

      expect(declared.params).toEqual(normalizeInputParams(["int", "java.lang.String"], expectedSettings));
      expect(declared.returns).toEqual({ ...expectedSettings, decoder: "hashCode" });
      expect(onlyReturns).not.toHaveProperty("params");
      expect(onlyReturns.returns?.decoder).toBe("hex");
    });

    it("keeps empty params, which select the overload without parameters", () => {
      expect(normalizeJavaHook("com.example.Foo", { method: "bar", params: [] }, settings).params).toEqual([]);
    });

    it("keeps argFilter, slice, limits and decoders on params and returns", () => {
      const hook = normalizeJavaHook(
        "com.example.Foo",
        {
          method: "bar",
          settings: { byteFormat: "hex" },
          params: [
            ["[B", "data", { decoder: "base64", argFilter: { matches: "^a" }, slice: { length: "len" }, maxLength: 7 }],
            ["int", "len", { decoder: { bitmask: { A: 1 } } }],
            ["int", "mode", { decoder: { constant: { class: "javax.crypto.Cipher", fields: "*_MODE" } } }],
          ],
          returns: { decoder: { constant: { B: 2 } } },
        },
        settings,
      );

      const inherited: DecoderSettings = { ...DEFAULT_DECODER_SETTINGS, byteFormat: "hex" };
      expect(hook.params!.map((param) => param.settings)).toEqual([
        { ...inherited, decoder: "base64", argFilter: { matches: "^a" }, slice: { length: "len" }, maxLength: 7 },
        { ...inherited, decoder: "bitmask", decoderOptions: { constants: { A: 1 } } },
        { ...inherited, decoder: "constant", decoderOptions: { class: "javax.crypto.Cipher", fields: "*_MODE" } },
      ]);
      expect(hook.returns).toEqual({ ...inherited, decoder: "constant", decoderOptions: { constants: { B: 2 } } });
    });
  });
});
