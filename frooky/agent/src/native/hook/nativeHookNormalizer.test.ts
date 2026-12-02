import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../../shared/defaultValues";
import { InputFrookyConfig } from "../../shared/frookyConfig";
import { FrookySettings } from "../../shared/frookySettings";
import { InputJavaHookCollection } from "../../shared/inputParsing/inputJavaHookCollection";
import { InputNativeHookCollection } from "../../shared/inputParsing/inputNativeHookCollection";
import { logger } from "../../shared/logger";
import { NativeHookNormalizer } from "./nativeHookNormalizer";

const defaultSettings: FrookySettings = {
  hookSettings: { ...DEFAULT_HOOK_SETTINGS },
  decoderSettings: { ...DEFAULT_BASE_DECODER_SETTINGS },
};

describe("NativeHookNormalizer", () => {
  const normalizer = new NativeHookNormalizer();

  describe("getPlatformHookCollections()", () => {
    it("returns an empty array for an empty hookCollection list", () => {
      const config: InputFrookyConfig = { hookCollections: [] };
      expect(normalizer.getPlatformHookCollections(config)).toEqual([]);
    });

    it("returns only the native hook collections from a mixed hookCollection list, preserving order", () => {
      const nativeCollectionA: InputNativeHookCollection = { module: "libc.so", hooks: [] };
      const javaCollection: InputJavaHookCollection = { javaClass: "com.example.A", hooks: [] };
      const nativeCollectionB: InputNativeHookCollection = { module: "libssl.so", hooks: [] };
      const config: InputFrookyConfig = {
        hookCollections: [nativeCollectionA, javaCollection, nativeCollectionB] as unknown as InputNativeHookCollection[],
      };

      expect(normalizer.getPlatformHookCollections(config)).toEqual([nativeCollectionA, nativeCollectionB]);
    });

    it("returns an empty array when there are no native hook collections", () => {
      const javaCollection: InputJavaHookCollection = { javaClass: "com.example.A", hooks: [] };
      const config: InputFrookyConfig = { hookCollections: [javaCollection] as unknown as InputNativeHookCollection[] };

      expect(normalizer.getPlatformHookCollections(config)).toEqual([]);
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

    it("returns an empty array when the config has no native hook collections", () => {
      const config: InputFrookyConfig = { hookCollections: [] };
      expect(normalizer.normalizeHooks(config, defaultSettings)).toEqual([]);
    });

    it("normalizes a plain symbol-name hook into a full NativeHookDeclaration", () => {
      const nativeCollection: InputNativeHookCollection = { module: "libfoo.so", hooks: ["custom_func"] };
      const config: InputFrookyConfig = { hookCollections: [nativeCollection] };

      const result = normalizer.normalizeHooks(config, defaultSettings);

      expect(result).toEqual([
        { symbol: "custom_func", module: "libfoo.so", hookSettings: DEFAULT_HOOK_SETTINGS, decoderSettings: DEFAULT_BASE_DECODER_SETTINGS },
      ]);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it("collects hooks from multiple native hook collections, ignoring non-native hook collections", () => {
      const nativeCollectionA: InputNativeHookCollection = { module: "libfoo.so", hooks: ["funcA"] };
      const javaCollection: InputJavaHookCollection = { javaClass: "com.example.A", hooks: ["foo"] };
      const nativeCollectionB: InputNativeHookCollection = { module: "libssl.so", hooks: ["SSL_write"] };
      const config: InputFrookyConfig = {
        hookCollections: [nativeCollectionA, javaCollection, nativeCollectionB] as unknown as InputNativeHookCollection[],
      };

      const result = normalizer.normalizeHooks(config, defaultSettings);

      expect(result.map((hook) => hook.symbol)).toEqual(["funcA", "SSL_write"]);
    });

    it("normalizes params and returns using the merged decoder settings", () => {
      const nativeCollection: InputNativeHookCollection = {
        module: "libfoo.so",
        hooks: [{ symbol: "custom_func", params: ["void *", "void *", "size_t"], returns: "void *" }],
      };
      const config: InputFrookyConfig = { hookCollections: [nativeCollection] };

      const result = normalizer.normalizeHooks(config, defaultSettings);

      expect(result[0].params).toEqual([
        { type: "void *", direction: "in", settings: DEFAULT_DECODER_SETTINGS },
        { type: "void *", direction: "in", settings: DEFAULT_DECODER_SETTINGS },
        { type: "size_t", direction: "in", settings: DEFAULT_DECODER_SETTINGS },
      ]);
      expect(result[0].returns).toEqual({ type: "void *", settings: DEFAULT_DECODER_SETTINGS });
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it("normalizes an offset hook written as an unquoted YAML hex number", () => {
      const nativeCollection: InputNativeHookCollection = { module: "libfoo.so", hooks: [{ offset: 0x1a2b4 }] };
      const config: InputFrookyConfig = { hookCollections: [nativeCollection] };

      const result = normalizer.normalizeHooks(config, defaultSettings);

      expect(result.map((hook) => hook.offset)).toEqual(["0x1a2b4"]);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    describe("high-frequency libc hook warnings", () => {
      it("warns when nativeStackTrace is enabled on a high-frequency libc function", () => {
        const config: InputFrookyConfig = {
          hookCollections: [
            {
              module: "libc.so",
              hookSettings: { nativeStackTrace: true },
              hooks: ["open"],
            },
          ],
        };

        normalizer.normalizeHooks(config, defaultSettings);

        expect(warnSpy).toHaveBeenCalled();
        const messages = warnSpy.mock.calls.map((call) => String(call[0]));
        expect(messages.some((msg) => msg.includes("Capturing stack traces on high-frequency libc function 'open' in 'libc.so'"))).toBe(true);
      });

      it("warns when javaStackTrace is enabled on a high-frequency libc function", () => {
        const config: InputFrookyConfig = {
          hookCollections: [
            {
              module: "libc.so",
              hookSettings: { javaStackTrace: true },
              hooks: ["read"],
            },
          ],
        };

        normalizer.normalizeHooks(config, defaultSettings);

        expect(warnSpy).toHaveBeenCalled();
        const messages = warnSpy.mock.calls.map((call) => String(call[0]));
        expect(messages.some((msg) => msg.includes("Capturing stack traces on high-frequency libc function 'read' in 'libc.so'"))).toBe(true);
      });

      it("notes that early hooks get no Java frames before targetReady", () => {
        const infoSpy = spyOn(logger, "info");
        try {
          const hooksWith = (hookSettings: InputNativeHookCollection["hookSettings"]) =>
            normalizer.normalizeHooks({ hookCollections: [{ module: "libapp.so", hooks: ["run"], hookSettings }] }, defaultSettings);
          hooksWith({ early: true, javaStackTrace: true });
          hooksWith({ early: true, nativeStackTrace: true });
          hooksWith({ javaStackTrace: true });
          const notes = infoSpy.mock.calls.map((call) => String(call[0])).filter((message) => message.includes("before-ready"));
          expect(notes).toEqual([
            "libapp.so!run has early: true and javaStackTrace: its calls before targetReady get native frames, but no Java frames (skipped: before-ready), as walking the Java stack of a thread that is still attaching to the Java VM crashes the app.",
          ]);
        } finally {
          infoSpy.mockRestore();
        }
      });

      describe("blocked functions", () => {
        const warnings = () => warnSpy.mock.calls.map((call) => String(call[0]));
        const hooksOf = (module: string, hooks: InputNativeHookCollection["hooks"], hookSettings?: InputNativeHookCollection["hookSettings"]) =>
          normalizer.normalizeHooks({ hookCollections: [{ module, hooks, hookSettings }] }, defaultSettings);

        it("skips a function the hook breaks the app on", () => {
          expect(hooksOf("libc.so", ["pthread_getspecific", "getpid"]).map((hook) => hook.symbol)).toEqual(["getpid"]);
          expect(warnings()).toEqual([
            "Skipping hook for native function 'pthread_getspecific' from module 'libc.so': Frida's Interceptor uses it itself, so installing the hook hangs the app.",
          ]);
        });

        it("matches the module by its file name", () => {
          expect(hooksOf("libdl.so", ["dlopen"])).toEqual([]);
          expect(hooksOf("libdl", ["dlopen"])).toEqual([]);
          expect(hooksOf("libc.so", ["dlopen"]).map((hook) => hook.symbol)).toEqual(["dlopen"]);
        });

        it("skips a function only under the runtime it breaks", () => {
          expect(hooksOf("libc.so", ["memset", "clock_gettime"]).map((hook) => hook.symbol)).toEqual(["memset", "clock_gettime"]);

          const script = globalThis as unknown as { Script: { runtime: string } };
          const originalScript = script.Script;
          script.Script = { runtime: "V8" };
          try {
            expect(hooksOf("libc.so", ["memset", "clock_gettime"])).toEqual([]);
          } finally {
            script.Script = originalScript;
          }
          expect(warnings()[0]).toBe(
            "Skipping hook for native function 'memset' from module 'libc.so': V8 calls it itself while it runs a hook, which re-enters V8 and crashes the app. Use the default QuickJS runtime to hook it.",
          );
        });

        it("keeps a hook without the stack traces that crash in it", () => {
          const [hook] = hooksOf("libc.so", ["sigprocmask"], { nativeStackTrace: true, javaStackTrace: true });

          expect(hook.hookSettings!.nativeStackTrace).toBe(false);
          expect(hook.hookSettings!.javaStackTrace).toBe(false);
          expect(warnings()).toEqual([
            "No stack traces for native function 'sigprocmask' from module 'libc.so': the native stack walk crashes the app in it.",
          ]);
        });

        it("keeps a hook without stack traces only under the runtime and with the early setting they break in", () => {
          const stackTraces = { nativeStackTrace: true, javaStackTrace: true };
          const script = globalThis as unknown as { Script: { runtime: string } };
          const originalScript = script.Script;
          script.Script = { runtime: "V8" };
          try {
            const [early] = hooksOf("libc.so", ["mmap"], { ...stackTraces, early: true, callerFilter: ["^libapp\\.so$"] });
            const [late] = hooksOf("libc.so", ["mmap"], stackTraces);
            expect(early.hookSettings!.nativeStackTrace).toBe(false);
            expect(early.hookSettings!.javaStackTrace).toBe(false);
            expect(late.hookSettings!.nativeStackTrace).toBe(true);
          } finally {
            script.Script = originalScript;
          }
          expect(
            hooksOf("libc.so", ["mmap"], { ...stackTraces, early: true, callerFilter: ["^libapp\\.so$"] })[0].hookSettings!.nativeStackTrace,
          ).toBe(true);
          expect(warnings()).toContain(
            "No stack traces for native function 'mmap' from module 'libc.so': with early: true, a stack trace in it under V8 stops the app's start-up.",
          );
        });

        it("keeps a hook with a callerFilter, which needs no stack walk", () => {
          expect(hooksOf("libc.so", ["sigprocmask"], { callerFilter: ["^libapp\\.so$"] }).length).toBe(1);
          expect(warnings()).toEqual([]);
        });
      });

      it("does not warn on non-libc module even if symbol matches high-frequency name", () => {
        const config: InputFrookyConfig = {
          hookCollections: [
            {
              module: "libcustom.so",
              hooks: ["open"],
            },
          ],
        };

        normalizer.normalizeHooks(config, defaultSettings);

        expect(warnSpy).not.toHaveBeenCalled();
      });

      it("does not warn on low-frequency libc functions", () => {
        const config: InputFrookyConfig = {
          hookCollections: [
            {
              module: "libc.so",
              hooks: ["getenv", "unlink"],
            },
          ],
        };

        normalizer.normalizeHooks(config, defaultSettings);

        expect(warnSpy).not.toHaveBeenCalled();
      });

      it("warns when early is true on a high-frequency libc function without a callerFilter", () => {
        const config: InputFrookyConfig = {
          hookCollections: [
            {
              module: "libc.so",
              hookSettings: { early: true },
              hooks: ["open"],
            },
          ],
        };

        normalizer.normalizeHooks(config, defaultSettings);

        expect(warnSpy).toHaveBeenCalled();
        const messages = warnSpy.mock.calls.map((call) => String(call[0]));
        expect(
          messages.some((msg) =>
            msg.includes(
              "Early hooking enabled for high-frequency libc function 'open' in 'libc.so' without a callerFilter. This can cause deadlocks or ANRs (Application Not Responding)",
            ),
          ),
        ).toBe(true);
      });

      it("does not warn when early is true on a high-frequency libc function with a callerFilter", () => {
        const config: InputFrookyConfig = {
          hookCollections: [
            {
              module: "libc.so",
              hookSettings: { early: true, callerFilter: ["libapp.so"] },
              hooks: ["open"],
            },
          ],
        };

        normalizer.normalizeHooks(config, defaultSettings);

        expect(warnSpy).not.toHaveBeenCalled();
      });

      it("does not warn when early is false on a high-frequency libc function without callerFilter and no stack traces", () => {
        const config: InputFrookyConfig = {
          hookCollections: [
            {
              module: "libc.so",
              hookSettings: { early: false },
              hooks: ["open"],
            },
          ],
        };

        normalizer.normalizeHooks(config, defaultSettings);

        expect(warnSpy).not.toHaveBeenCalled();
      });
    });
  });
});

export {};
