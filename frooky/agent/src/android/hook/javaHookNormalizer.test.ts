import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../../shared/defaultValues";
import { InputFrookyConfig } from "../../shared/frookyConfig";
import { FrookySettings } from "../../shared/frookySettings";
import { InputJavaHookCollection } from "../../shared/inputParsing/inputJavaHookCollection";
import { InputNativeHookCollection } from "../../shared/inputParsing/inputNativeHookCollection";
import { logger } from "../../shared/logger";
import { JavaHookNormalizer } from "./javaHookNormalizer";

const defaultSettings: FrookySettings = {
  hookSettings: { ...DEFAULT_HOOK_SETTINGS },
  decoderSettings: { ...DEFAULT_BASE_DECODER_SETTINGS },
};

describe("JavaHookNormalizer", () => {
  const normalizer = new JavaHookNormalizer();

  describe("getHookCollections()", () => {
    it("returns an empty array for an empty hookCollection list", () => {
      const config: InputFrookyConfig = { hookCollections: [] };
      expect(normalizer.getHookCollections(config)).toEqual([]);
    });

    it("returns only the java hook collections from a mixed hookCollection list, preserving order", () => {
      const javaCollectionA: InputJavaHookCollection = { javaClass: "com.example.A", hooks: [] };
      const nativeCollection: InputNativeHookCollection = { module: "libc.so", hooks: [] };
      const javaCollectionB: InputJavaHookCollection = { javaClass: "com.example.B", hooks: [] };
      const config: InputFrookyConfig = {
        hookCollections: [javaCollectionA, nativeCollection, javaCollectionB] as unknown as InputJavaHookCollection[],
      };

      expect(normalizer.getHookCollections(config)).toEqual([javaCollectionA, javaCollectionB]);
    });

    it("returns an empty array when there are no java hook collections", () => {
      const nativeCollection: InputNativeHookCollection = { module: "libc.so", hooks: [] };
      const config: InputFrookyConfig = { hookCollections: [nativeCollection] as unknown as InputJavaHookCollection[] };

      expect(normalizer.getHookCollections(config)).toEqual([]);
    });
  });

  describe("normalizeHooks()", () => {
    let warnSpy: Mock;

    beforeEach(() => {
      warnSpy = spyOn(logger, "warn");
    });

    afterEach(() => {
      warnSpy.mockRestore();
    });

    it("returns an empty array when the config has no java hook collections", () => {
      const config: InputFrookyConfig = { hookCollections: [] };
      expect(normalizer.normalizeHooks(config, defaultSettings)).toEqual([]);
    });

    it("normalizes a plain method-name hook into a full JavaHookDeclaration", () => {
      const javaCollection: InputJavaHookCollection = { javaClass: "com.example.Foo", hooks: ["bar"] };
      const config: InputFrookyConfig = { hookCollections: [javaCollection] };

      const result = normalizer.normalizeHooks(config, defaultSettings);

      expect(result).toEqual([
        { javaClass: "com.example.Foo", method: "bar", hookSettings: DEFAULT_HOOK_SETTINGS, decoderSettings: DEFAULT_BASE_DECODER_SETTINGS },
      ]);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it("collects hooks from multiple java hook collections, ignoring non-java hook collections", () => {
      const javaCollectionA: InputJavaHookCollection = { javaClass: "com.example.A", hooks: ["foo"] };
      const nativeCollection: InputNativeHookCollection = { module: "libc.so", hooks: ["bar"] };
      const javaCollectionB: InputJavaHookCollection = { javaClass: "com.example.B", hooks: ["baz"] };
      const config: InputFrookyConfig = {
        hookCollections: [javaCollectionA, nativeCollection, javaCollectionB] as unknown as InputJavaHookCollection[],
      };

      const result = normalizer.normalizeHooks(config, defaultSettings);

      expect(result.map((hook) => hook.method)).toEqual(["foo", "baz"]);
    });

    it("cascades settings from file to collection to hook to overloads", () => {
      const fileSettings: FrookySettings = {
        hookSettings: { ...DEFAULT_HOOK_SETTINGS, maxStackFrames: 10, callerFilter: ["^file"] },
        decoderSettings: { ...DEFAULT_BASE_DECODER_SETTINGS, maxDepth: 3 },
      };
      const javaCollection: InputJavaHookCollection = {
        javaClass: "com.example.Foo",
        hookSettings: { maxStackFrames: 20 },
        decoderSettings: { maxItems: 7 },
        hooks: [
          "plain",
          {
            method: "overridden",
            hookSettings: { maxStackFrames: 30 },
            decoderSettings: { decoder: "hashCode" },
            overloads: [{ params: ["java.lang.Object"], returns: { maxItems: 9 } }],
          },
        ],
      };

      const [plain, overridden] = normalizer.normalizeHooks({ hookCollections: [javaCollection] }, fileSettings);

      expect(plain.hookSettings).toEqual({ ...DEFAULT_HOOK_SETTINGS, maxStackFrames: 20, callerFilter: ["^file"] });
      expect(plain.decoderSettings).toEqual({ maxDepth: 3, maxItems: 7 });
      expect(overridden.hookSettings).toEqual({ ...DEFAULT_HOOK_SETTINGS, maxStackFrames: 30, callerFilter: ["^file"] });
      expect(overridden.overloads![0].params[0].settings).toEqual({ maxDepth: 3, maxItems: 7, decoder: "hashCode" });
      expect(overridden.overloads![0].returns).toEqual({ maxDepth: 3, maxItems: 9, decoder: "hashCode" });
    });

    it("merges decoderOptions.constants with the decoder of the hook", () => {
      const javaCollection: InputJavaHookCollection = {
        javaClass: "com.example.Foo",
        hooks: [
          { method: "a", overloads: [{ params: [["int", "mode", { decoder: "constants", decoderOptions: { constants: { A: 1 } } }]] }] },
          {
            method: "b",
            decoderSettings: { decoder: "bitmask" },
            overloads: [
              { params: [["int", "flags", { decoderOptions: { constants: { B: 2 } } }]], returns: { decoderOptions: { constants: { C: 4 } } } },
            ],
          },
        ],
      };

      const result = normalizer.normalizeHooks({ hookCollections: [javaCollection] }, defaultSettings);

      expect(result.map((hook) => hook.method)).toEqual(["a", "b"]);
      expect(result[1].overloads?.[0].params[0].settings).toEqual({
        ...DEFAULT_DECODER_SETTINGS,
        decoder: "bitmask",
        decoderOptions: { constants: { B: 2 } },
      });
      expect(warnSpy).not.toHaveBeenCalled();
    });

    describe("blocked methods", () => {
      const warnings = () => warnSpy.mock.calls.map((call) => String(call[0]));
      const hooksOf = (javaClass: string, hooks: InputJavaHookCollection["hooks"]) =>
        normalizer.normalizeHooks({ hookCollections: [{ javaClass, hooks }] }, defaultSettings);

      it("skips a method the hook breaks the app on", () => {
        expect(hooksOf("java.lang.String", ["$init", "equals"]).map((hook) => hook.method)).toEqual(["equals"]);
        expect(warnings()).toHaveLength(1);
        expect(warnings()[0]).toContain("Skipping hook for java method '$init' from class 'java.lang.String': ART runs a String constructor");
        expect(warnings()[0]).toContain("Hook the newStringFrom* methods of java.lang.StringFactory instead.");
      });

      it("skips java.lang.Object.$init", () => {
        expect(hooksOf("java.lang.Object", ["$init"]).map((hook) => hook.method)).toEqual([]);
        expect(warnings()).toHaveLength(1);
        expect(warnings()[0]).toContain("Skipping hook for java method '$init' from class 'java.lang.Object'");
      });

      it("skips java.lang.Object.getClass, and keeps the other methods of java.lang.Object", () => {
        expect(hooksOf("java.lang.Object", ["getClass", "hashCode"]).map((hook) => hook.method)).toEqual(["hashCode"]);
        expect(warnings()).toHaveLength(1);
        expect(warnings()[0]).toContain("Skipping hook for java method 'getClass' from class 'java.lang.Object'");
      });

      it("matches the class by its full name", () => {
        expect(hooksOf("com.example.String", ["$init"]).map((hook) => hook.method)).toEqual(["$init"]);
      });

      it("keeps the overloads of a method that aren't blocked", () => {
        const [hook] = hooksOf("java.lang.Class", [
          { method: "forName", overloads: [{ params: ["java.lang.String"] }, { params: ["java.lang.String", "boolean", "java.lang.ClassLoader"] }] },
        ]);

        expect(hook.overloads!.map((overload) => overload.params.map((param) => param.type))).toEqual([
          ["java.lang.String", "boolean", "java.lang.ClassLoader"],
        ]);
        expect(warnings()).toEqual([
          "Skipping hook for java method 'forName(java.lang.String)' from class 'java.lang.Class': it uses its caller's class loader, which the hook turns into the boot class loader, so it doesn't find the app's classes.",
        ]);
      });

      it("skips a hook whose declared overloads are all blocked", () => {
        expect(hooksOf("java.lang.Class", [{ method: "forName", overloads: [{ params: ["java.lang.String"] }] }])).toEqual([]);
      });

      it("leaves a hook on every overload of a partly blocked method to the resolver", () => {
        expect(hooksOf("java.lang.Class", ["forName"]).map((hook) => hook.method)).toEqual(["forName"]);
        expect(warnings()).toEqual([]);
      });
    });
  });
});
