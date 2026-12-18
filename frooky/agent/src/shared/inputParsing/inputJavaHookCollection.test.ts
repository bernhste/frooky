import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../defaultValues";
import { CallerFilter, FrookySettings } from "../frookySettings";
import { logger } from "../logger";
import { normalizeInputParams } from "./inputDecodableTypes";
import { InputJavaHookCollection, InputJavaHookDetails, isJavaHookCollection, normalizeJavaHook } from "./inputJavaHookCollection";
import { mergeCollectionSettings } from "./inputSettings";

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

  describe("mergeCollectionSettings()", () => {
    const defaultSettings: FrookySettings = {
      hookSettings: { ...DEFAULT_HOOK_SETTINGS },
      decoderSettings: { ...DEFAULT_BASE_DECODER_SETTINGS },
    };

    it("falls back to the passed-in settings when the collection declares none", () => {
      expect(mergeCollectionSettings({}, defaultSettings)).toEqual(defaultSettings);
    });

    it("merges partial collection settings on top of file settings", () => {
      const fileSettings: FrookySettings = {
        hookSettings: { ...DEFAULT_HOOK_SETTINGS, maxStackFrames: 5, callerFilter: { startsWith: "file" } },
        decoderSettings: { ...DEFAULT_BASE_DECODER_SETTINGS, maxDepth: 42, maxItems: 25 },
      };

      expect(mergeCollectionSettings({ hookSettings: { maxStackFrames: 99 }, decoderSettings: { maxDepth: 7 } }, fileSettings)).toEqual({
        hookSettings: { ...DEFAULT_HOOK_SETTINGS, maxStackFrames: 99, callerFilter: { startsWith: "file" } },
        decoderSettings: { ...DEFAULT_BASE_DECODER_SETTINGS, maxDepth: 7, maxItems: 25 },
      });
    });
  });

  describe("normalizeJavaHook()", () => {
    const hookSettings = { ...DEFAULT_HOOK_SETTINGS };
    const decoderSettings = { ...DEFAULT_BASE_DECODER_SETTINGS };

    it("normalizes a plain method name string into a full JavaHookDeclaration", () => {
      expect(normalizeJavaHook("com.example.Foo", "bar", hookSettings, decoderSettings)).toEqual({
        javaClass: "com.example.Foo",
        method: "bar",
        hookSettings,
        decoderSettings,
      });
    });

    it("normalizes Java and Frida syntax to the same types and callerFilter, and keeps the declared types", () => {
      const normalize = (types: string[], callerFilter: CallerFilter) =>
        normalizeJavaHook("a.Foo", { method: "bar", overloads: [{ params: types }] }, { ...hookSettings, callerFilter }, decoderSettings);

      const java = normalize(["byte[]", "int[][]", "java.lang.String..."], { matches: "a.Outer$Inner|a.Api.$init" });
      const frida = normalize(["[B", "[[I", "[Ljava.lang.String;"], { matches: "a.Outer\\$Inner|a.Api.<init>" });

      expect(java.hookSettings).toEqual(frida.hookSettings);
      expect(java.overloads![0].params.map(({ type }) => type)).toEqual(["[B", "[[I", "[Ljava.lang.String;"]);
      expect(frida.overloads![0].params.map(({ type }) => type)).toEqual(["[B", "[[I", "[Ljava.lang.String;"]);
      expect(java.overloads![0].params.map(({ declaredType }) => declaredType)).toEqual(["byte[]", "int[][]", "java.lang.String..."]);
      expect(frida.overloads![0].params.map(({ declaredType }) => declaredType)).toEqual(["[B", "[[I", "[Ljava.lang.String;"]);
    });

    it("keeps classLoader when set and omits it when undefined", () => {
      expect(normalizeJavaHook("com.example.Foo", "bar", hookSettings, decoderSettings, "com.example.Loader").classLoader).toBe("com.example.Loader");
      expect("classLoader" in normalizeJavaHook("com.example.Foo", "bar", hookSettings, decoderSettings)).toBe(false);
    });

    it("normalizes a [method, decoderSettings] tuple, merging its decoderSettings on top of the collection's", () => {
      // @ts-expect-error Native-only decoders are rejected on Java hooks at compile time.
      const _invalidHook: InputJavaHookCollection = { javaClass: "com.example.Foo", hooks: [["bar", { decoder: "fd" }]] };
      void _invalidHook;
      const hook = normalizeJavaHook("com.example.Foo", ["bar", { decoder: "string" }], hookSettings, {
        ...decoderSettings,
        maxDepth: 30,
      });

      expect(hook).toEqual({
        javaClass: "com.example.Foo",
        method: "bar",
        hookSettings,
        decoderSettings: { ...decoderSettings, maxDepth: 30, decoder: "string" },
      });
    });

    it("merges the hook's own partial settings on top of the collection's", () => {
      const hook = normalizeJavaHook(
        "com.example.Foo",
        { method: "bar", hookSettings: { maxStackFrames: 40 }, decoderSettings: { maxDepth: 40 } } as InputJavaHookDetails,
        { ...hookSettings, maxStackFrames: 30, callerFilter: { startsWith: "collection" } },
        { ...decoderSettings, maxDepth: 30, maxItems: 30 },
      );

      expect(hook.hookSettings).toEqual({ ...hookSettings, maxStackFrames: 40, callerFilter: { matches: "^collection" } });
      expect(hook.decoderSettings).toEqual({ ...decoderSettings, maxDepth: 40, maxItems: 30 });
    });

    it("normalizes overloads and returns using the hook's merged decoderSettings", () => {
      const hook = normalizeJavaHook(
        "com.example.Foo",
        {
          method: "bar",
          decoderSettings: { maxDepth: 40 },
          overloads: [{ params: ["int", "java.lang.String"], returns: { decoder: "hashCode" } }, { params: ["int"] }],
        },
        hookSettings,
        { ...decoderSettings, maxItems: 20 },
      );

      expect(hook.overloads?.[0]).toEqual({
        params: normalizeInputParams(["int", "java.lang.String"], { ...DEFAULT_DECODER_SETTINGS, maxDepth: 40, maxItems: 20 }).map((param) => ({
          ...param,
          declaredType: param.type,
        })),
        returns: { ...DEFAULT_DECODER_SETTINGS, maxDepth: 40, maxItems: 20, decoder: "hashCode" },
      });
      expect(hook.overloads?.[1].returns).toBeUndefined();
    });

    it("keeps argFilter, length, param decoder overrides and decoderOptions on params and returns", () => {
      const warnSpy = spyOn(logger, "warn");
      try {
        const hook = normalizeJavaHook(
          "com.example.Foo",
          {
            method: "bar",
            decoderSettings: { decoder: "hashCode" },
            overloads: [
              {
                params: [
                  ["[B", "data", { decoder: "base64", argFilter: { matches: "^a" }, length: "len" }],
                  ["int", "len", { decoder: "bitmask", decoderOptions: { constants: { A: 1 } } }],
                ],
                returns: { decoder: "bitmask", decoderOptions: { constants: { B: 2 } } },
              },
            ],
          },
          hookSettings,
          decoderSettings,
        );

        const overload = hook.overloads![0];
        expect(overload.params[0].settings).toEqual({ ...DEFAULT_DECODER_SETTINGS, decoder: "base64", argFilter: { matches: "^a" }, length: "len" });
        expect(overload.params[1].settings).toEqual({ ...DEFAULT_DECODER_SETTINGS, decoder: "bitmask", decoderOptions: { constants: { A: 1 } } });
        expect(overload.returns).toEqual({ ...DEFAULT_DECODER_SETTINGS, decoder: "bitmask", decoderOptions: { constants: { B: 2 } } });
        expect(warnSpy).not.toHaveBeenCalled();
      } finally {
        warnSpy.mockRestore();
      }
    });
  });
});

export {};
