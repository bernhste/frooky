import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_DECODER_SETTINGS, DEFAULT_FROOKY_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../defaultValues";
import { logger } from "../logger";
import { normalizeInputParams, normalizeInputReturn } from "./inputDecodableTypes";
import type { InputNativeHookCollection, InputNativeHookDetails } from "./inputNativeHookCollection";
import { isNativeHookCollection, normalizeModuleOffset, normalizeNativeHook } from "./inputNativeHookCollection";

describe("inputNativeHookCollection", () => {
  describe("isNativeHookCollection()", () => {
    it("returns true for a valid InputNativeHookCollection", () => {
      const nativeHookCollection: InputNativeHookCollection = { module: "libc.so", hooks: [] };
      expect(isNativeHookCollection(nativeHookCollection)).toBeTruthy();
    });

    it("returns true when module is the only property present", () => {
      expect(isNativeHookCollection({ module: "libc.so" })).toBeTruthy();
    });

    it("returns false for a java hook collection (no module property)", () => {
      expect(isNativeHookCollection({ javaClass: "com.example.Foo", hooks: [] })).toBeFalsy();
    });

    it("returns false for an objc hook collection (no module property)", () => {
      expect(isNativeHookCollection({ type: "objc", objcClass: "NSString", hooks: [] })).toBeFalsy();
    });

    it("returns false when module and javaClass are both present", () => {
      expect(isNativeHookCollection({ module: "libc.so", javaClass: "com.example.Foo" })).toBeFalsy();
    });

    it("returns false when module and objcClass are both present", () => {
      expect(isNativeHookCollection({ module: "libc.so", objcClass: "NSString" })).toBeFalsy();
    });

    it("returns false for an empty object", () => {
      expect(isNativeHookCollection({})).toBeFalsy();
    });
  });

  describe("normalizeNativeHook()", () => {
    const hookSettings = { ...DEFAULT_HOOK_SETTINGS };
    const decoderSettings = { ...DEFAULT_BASE_DECODER_SETTINGS };

    it("normalizes a plain symbol string into a full NativeHookDeclaration", () => {
      expect(normalizeNativeHook("malloc", "libc.so", { hookSettings, decoderSettings })).toEqual({
        symbol: "malloc",
        module: "libc.so",
        hookSettings,
        decoderSettings,
      });
    });

    it("normalizes a [symbol, settings] tuple, merging its settings on top of the collection's", () => {
      // @ts-expect-error Java-only decoders are rejected on native values at compile time.
      const _invalidHook: InputNativeHookCollection = { module: "libc.so", hooks: [{ symbol: "malloc", returns: ["int", { decoder: "getters" }] }] };
      // @ts-expect-error Return-only `errno` is rejected on native parameters at compile time.
      const _invalidParam: InputNativeHookDetails = { symbol: "open", params: [["const char *", "p", { errno: true }]] };
      void _invalidHook;
      void _invalidParam;
      const hook = normalizeNativeHook(["malloc", { byteFormat: "hex", nativeStackTrace: true }], "libc.so", {
        hookSettings,
        decoderSettings: { ...decoderSettings, maxDepth: 30 },
      });

      expect(hook).toEqual({
        symbol: "malloc",
        module: "libc.so",
        hookSettings: { ...hookSettings, nativeStackTrace: true },
        decoderSettings: { ...decoderSettings, maxDepth: 30, byteFormat: "hex" },
      });
    });

    it("normalizes an offset hook, keeping offset instead of symbol", () => {
      expect(normalizeNativeHook({ offset: "0x1a2b4" }, "libfoo.so", { hookSettings, decoderSettings })).toEqual({
        offset: "0x1a2b4",
        module: "libfoo.so",
        hookSettings,
        decoderSettings,
      });
    });

    it("merges the hook's own partial settings on top of the collection's", () => {
      const hook = normalizeNativeHook({ symbol: "malloc", settings: { maxStackFrames: 40, maxDepth: 40 } }, "libc.so", {
        hookSettings: { ...hookSettings, maxStackFrames: 30, callerFilter: { startsWith: "collection" } },
        decoderSettings: { ...decoderSettings, maxDepth: 30, maxItems: 30 },
      });

      expect(hook.hookSettings).toEqual({ ...hookSettings, maxStackFrames: 40, callerFilter: { startsWith: "collection" } });
      expect(hook.decoderSettings).toEqual({ ...decoderSettings, maxDepth: 40, maxItems: 30 });
    });

    it("normalizes params and returns using the hook's merged settings, leaving omitted ones undefined", () => {
      const bare = normalizeNativeHook({ symbol: "malloc" }, "libc.so", { hookSettings, decoderSettings });
      expect(bare.params).toBeUndefined();
      expect(bare.returns).toBeUndefined();

      const withTypes = normalizeNativeHook(
        { symbol: "memcpy", settings: { maxDepth: 40 }, params: ["void *", "size_t"], returns: "void *" },
        "libc.so",
        { hookSettings, decoderSettings: { ...decoderSettings, maxItems: 20 } },
      );
      const expectedSettings = { ...DEFAULT_DECODER_SETTINGS, maxDepth: 40, maxItems: 20 };

      expect(withTypes.params).toEqual(normalizeInputParams(["void *", "size_t"], expectedSettings));
      expect(withTypes.returns).toEqual(normalizeInputReturn("void *", expectedSettings));
    });

    it("keeps argFilter, slice and decoders on params and returns", () => {
      const warnSpy = spyOn(logger, "warn");
      try {
        const hook = normalizeNativeHook(
          {
            symbol: "foo",
            params: [
              ["char *", "buf", { decoder: "string", argFilter: { matches: "^a" }, slice: { length: "len" } }],
              ["int", "len", { decoder: { bitmask: { A: 1 } } }],
            ],
            returns: ["int", { maxItems: 9, decoder: { constant: { OK: 0 } } }],
          },
          "libfoo.so",
          { hookSettings, decoderSettings: { ...decoderSettings, maxItems: 7 } },
        );

        expect(hook.params![0].settings).toEqual({
          ...DEFAULT_DECODER_SETTINGS,
          maxItems: 7,
          decoder: "string",
          argFilter: { matches: "^a" },
          slice: { length: "len" },
        });
        expect(hook.params![1].settings).toEqual({
          ...DEFAULT_DECODER_SETTINGS,
          maxItems: 7,
          decoder: "bitmask",
          decoderOptions: { constants: { A: 1 } },
        });
        expect(hook.returns!.settings).toEqual({
          ...DEFAULT_DECODER_SETTINGS,
          maxItems: 9,
          decoder: "constant",
          decoderOptions: { constants: { OK: 0 } },
        });
        expect(warnSpy).not.toHaveBeenCalled();
      } finally {
        warnSpy.mockRestore();
      }
    });
  });

  it("takes a map with constants named like the keys of other forms, and no enum, which the host replaces", () => {
    const optionsOf = (constant: { enum: string } | Record<string, number>) =>
      normalizeNativeHook({ symbol: "f", params: [["int", { decoder: { constant } }]] }, "libapp.so", DEFAULT_FROOKY_SETTINGS).params![0].settings
        .decoderOptions;
    expect(optionsOf({ enum: 1, class: 2 })).toEqual({ constants: { enum: 1, class: 2 } });
    expect(() => optionsOf({ enum: "LAPolicy" })).toThrow("the host didn't replace the enum 'LAPolicy'");
  });

  describe("normalizeModuleOffset()", () => {
    it("turns a YAML number (an unquoted 0x1a2b4) into a hex string", () => {
      expect(normalizeModuleOffset(0x1a2b4)).toBe("0x1a2b4");
    });

    it("lowercases a hex string and drops leading zeros", () => {
      expect(normalizeModuleOffset("0x000000000001A2B4")).toBe("0x1a2b4");
      expect(normalizeModuleOffset("0x0")).toBe("0x0");
    });

    it("keeps an odd offset", () => {
      expect(normalizeModuleOffset("0x1a2b5")).toBe("0x1a2b5");
    });
  });
});
