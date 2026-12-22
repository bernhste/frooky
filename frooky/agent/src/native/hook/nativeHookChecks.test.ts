import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../../shared/defaultValues";
import type { InputFrookyConfig } from "../../shared/frookyConfig";
import type { FrookySettings } from "../../shared/frookySettings";
import type { NativeHookDeclaration } from "../../shared/hook/hookDeclaration";
import { normalizeKindHooks } from "../../shared/hook/hookKind";
import type { InputNativeHookCollection } from "../../shared/inputParsing/inputNativeHookCollection";
import { logger } from "../../shared/logger";
import type { TargetPlatform } from "../../shared/platform";
import { CURRENT_PLATFORM } from "../../shared/platform";
import type { PlatformStackTrace } from "../../shared/platformStackTrace";
import { moduleDefining } from "../../shared/testSupport";
import { nativeHookKind } from "../nativeHookKind";
import { applyBlockedFunctions, isLibcModule } from "./nativeHookChecks";

const fakeStackTrace: PlatformStackTrace = { build: () => ({ javaStackTrace: [], nativeStackTrace: [] }) };

const defaultSettings: FrookySettings = {
  hookSettings: { ...DEFAULT_HOOK_SETTINGS },
  decoderSettings: { ...DEFAULT_BASE_DECODER_SETTINGS },
};

function normalizeNative(config: InputFrookyConfig, settings: FrookySettings = defaultSettings, platform: TargetPlatform = "android") {
  return normalizeKindHooks<NativeHookDeclaration, InputNativeHookCollection>(
    nativeHookKind(fakeStackTrace, platform),
    config,
    settings,
    "hooks.yaml",
  );
}

// Script.runtime set to `runtime` while `fn` runs.
function underRuntime(runtime: string, fn: () => void): void {
  const script = globalThis as unknown as { Script: { runtime: string } };
  const originalScript = script.Script;
  script.Script = { runtime };
  try {
    fn();
  } finally {
    script.Script = originalScript;
  }
}

describe("native hook normalization and checks", () => {
  let warnSpy: Mock;

  beforeEach(() => {
    warnSpy = spyOn(logger, "warn");
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  it("returns an empty array when the config has no native hook collections", () => {
    expect(normalizeNative({ hookCollections: [] })).toEqual([]);
  });

  it("normalizes a plain symbol-name hook into a full NativeHookDeclaration", () => {
    const result = normalizeNative({ hookCollections: [{ module: "libfoo.so", hooks: ["custom_func"] }] });

    expect(result).toEqual([
      { symbol: "custom_func", module: "libfoo.so", hookSettings: DEFAULT_HOOK_SETTINGS, decoderSettings: DEFAULT_BASE_DECODER_SETTINGS },
    ]);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("collects hooks from multiple native hook collections, ignoring non-native hook collections", () => {
    const config: InputFrookyConfig = {
      hookCollections: [
        { module: "libfoo.so", hooks: ["funcA"] },
        { javaClass: "com.example.A", hooks: ["foo"] },
        { module: "libssl.so", hooks: ["SSL_write"] },
      ],
    };

    expect(normalizeNative(config).map((hook) => hook.symbol)).toEqual(["funcA", "SSL_write"]);
  });

  it("cascades settings from file to collection to hook to params and returns", () => {
    const fileSettings: FrookySettings = {
      hookSettings: { ...DEFAULT_HOOK_SETTINGS, maxStackFrames: 10, callerFilter: { startsWith: "file" } },
      decoderSettings: { ...DEFAULT_BASE_DECODER_SETTINGS, maxDepth: 3 },
    };
    const nativeCollection: InputNativeHookCollection = {
      module: "libfoo.so",
      settings: { maxStackFrames: 20, maxItems: 7 },
      hooks: [
        "plain",
        {
          symbol: "overridden",
          settings: { maxStackFrames: 30, byteFormat: "hex" },
          params: ["int"],
          returns: ["int", { maxItems: 9 }],
        },
      ],
    };

    const [plain, overridden] = normalizeNative({ hookCollections: [nativeCollection] }, fileSettings);

    expect(plain.hookSettings).toEqual({ ...DEFAULT_HOOK_SETTINGS, maxStackFrames: 20, callerFilter: { startsWith: "file" } });
    expect(plain.decoderSettings).toEqual({ maxDepth: 3, maxItems: 7, maxLength: 1000, byteFormat: "auto" });
    expect(overridden.hookSettings).toEqual({ ...DEFAULT_HOOK_SETTINGS, maxStackFrames: 30, callerFilter: { startsWith: "file" } });
    expect(overridden.params![0].settings).toEqual({ maxDepth: 3, maxItems: 7, maxLength: 1000, byteFormat: "hex" });
    expect(overridden.returns!.settings).toEqual({ maxDepth: 3, maxItems: 9, maxLength: 1000, byteFormat: "hex" });
  });

  it("normalizes params and returns using the merged decoder settings", () => {
    const result = normalizeNative({
      hookCollections: [{ module: "libfoo.so", hooks: [{ symbol: "custom_func", params: ["void *", "void *", "size_t"], returns: "void *" }] }],
    });

    expect(result[0].params).toEqual([
      { type: "void *", direction: "in", settings: DEFAULT_DECODER_SETTINGS },
      { type: "void *", direction: "in", settings: DEFAULT_DECODER_SETTINGS },
      { type: "size_t", direction: "in", settings: DEFAULT_DECODER_SETTINGS },
    ]);
    expect(result[0].returns).toEqual({ type: "void *", settings: DEFAULT_DECODER_SETTINGS });
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("normalizes an offset hook written as an unquoted YAML hex number", () => {
    const result = normalizeNative({ hookCollections: [{ module: "libfoo.so", hooks: [{ offset: 0x1a2b4 }] }] });

    expect(result.map((hook) => hook.offset)).toEqual(["0x1a2b4"]);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  describe("high-frequency libc hook warnings", () => {
    it("warns when nativeStackTrace is enabled on a high-frequency libc function", () => {
      normalizeNative({
        hookCollections: [{ module: "libc.so", settings: { nativeStackTrace: true }, hooks: ["open"] }],
      });

      expect(warnSpy).toHaveBeenCalled();
      const messages = warnSpy.mock.calls.map((call) => String(call[0]));
      expect(messages.join("\n")).toMatch("Capturing stack traces on high-frequency libc function 'open' in 'libc.so'");
    });

    it("warns when javaStackTrace is enabled on a high-frequency libc function", () => {
      normalizeNative({
        hookCollections: [{ module: "libc.so", settings: { javaStackTrace: true }, hooks: ["read"] }],
      });

      expect(warnSpy).toHaveBeenCalled();
      const messages = warnSpy.mock.calls.map((call) => String(call[0]));
      expect(messages.join("\n")).toMatch("Capturing stack traces on high-frequency libc function 'read' in 'libc.so'");
    });

    it("notes that early hooks get no Java frames before targetReady", () => {
      const infoSpy = spyOn(logger, "info");
      try {
        const hooksWith = (settings: InputNativeHookCollection["settings"]) =>
          normalizeNative({ hookCollections: [{ module: "libapp.so", hooks: ["run"], settings }] });
        hooksWith({ installEarly: true, javaStackTrace: true });
        hooksWith({ installEarly: true, nativeStackTrace: true });
        hooksWith({ javaStackTrace: true });
        const notes = infoSpy.mock.calls.map((call) => String(call[0])).filter((message) => message.includes("before-ready"));
        expect(notes).toEqual([
          "libapp.so!run has installEarly: true and javaStackTrace: its calls before targetReady get native frames, but no Java frames (skipped: before-ready), as walking the Java stack of a thread that is still attaching to the Java VM crashes the app.",
        ]);
      } finally {
        infoSpy.mockRestore();
      }
    });

    describe("blocked functions", () => {
      const warnings = () => warnSpy.mock.calls.map((call) => String(call[0]));
      const hooksOf = (module: string, hooks: InputNativeHookCollection["hooks"], settings?: InputNativeHookCollection["settings"]) =>
        normalizeNative({ hookCollections: [{ module, hooks, settings }] });

      it("skips a function the hook breaks the app on without warning about its unsupported settings", () => {
        const iosHooks = normalizeNative(
          { hookCollections: [{ module: "libsystem_pthread.dylib", settings: { installEarly: true }, hooks: ["pthread_getspecific"] }] },
          defaultSettings,
          "ios",
        );
        expect(iosHooks).toEqual([]);
        warnSpy.mockClear();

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

        underRuntime("V8", () => expect(hooksOf("libc.so", ["memset", "clock_gettime"])).toEqual([]));
        expect(warnings()[0]).toBe(
          "Skipping hook for native function 'memset' from module 'libc.so': V8 calls it itself while it runs a hook, which re-enters V8 and crashes the app. Use the default QuickJS runtime to hook it.",
        );
      });

      it("keeps a hook without the stack traces that crash in it", () => {
        const [hook] = hooksOf("libc.so", ["sigprocmask"], { nativeStackTrace: true, javaStackTrace: true });

        expect(hook.hookSettings.nativeStackTrace).toBe(false);
        expect(hook.hookSettings.javaStackTrace).toBe(false);
        expect(warnings()).toEqual([
          "No stack traces for native function 'sigprocmask' from module 'libc.so': the native stack walk crashes the app in it.",
        ]);
      });

      it("keeps a hook without stack traces only under the runtime and with the installEarly setting they break in", () => {
        const stackTraces = { nativeStackTrace: true, javaStackTrace: true };
        underRuntime("V8", () => {
          const [early] = hooksOf("libc.so", ["mmap"], { ...stackTraces, installEarly: true, callerFilter: { equals: "libapp.so" } });
          const [late] = hooksOf("libc.so", ["mmap"], stackTraces);
          expect(early.hookSettings.nativeStackTrace).toBe(false);
          expect(early.hookSettings.javaStackTrace).toBe(false);
          expect(late.hookSettings.nativeStackTrace).toBe(true);
        });
        expect(
          hooksOf("libc.so", ["mmap"], { ...stackTraces, installEarly: true, callerFilter: { equals: "libapp.so" } })[0].hookSettings
            .nativeStackTrace,
        ).toBe(true);
        expect(warnings()).toContain(
          "No stack traces for native function 'mmap' from module 'libc.so': with installEarly: true, a stack trace in it under V8 stops the app's start-up.",
        );
      });

      it("keeps a hook with a callerFilter, which needs no stack walk", () => {
        expect(hooksOf("libc.so", ["sigprocmask"], { callerFilter: { equals: "libapp.so" } })).toHaveLength(1);
        expect(warnings()).toEqual([]);
      });
    });

    it("does not warn on non-libc module even if symbol matches high-frequency name", () => {
      normalizeNative({ hookCollections: [{ module: "libcustom.so", hooks: ["open"] }] });

      expect(warnSpy).not.toHaveBeenCalled();
    });

    it("does not warn on low-frequency libc functions", () => {
      normalizeNative({ hookCollections: [{ module: "libc.so", hooks: ["getenv", "unlink"] }] });

      expect(warnSpy).not.toHaveBeenCalled();
    });

    it("warns when installEarly is true on a high-frequency libc function without a callerFilter", () => {
      normalizeNative({ hookCollections: [{ module: "libc.so", settings: { installEarly: true }, hooks: ["open"] }] });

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

    it("warns when installEarly is true on a high-frequency libc function with a `not` callerFilter", () => {
      normalizeNative({
        hookCollections: [{ module: "libc.so", settings: { installEarly: true, callerFilter: { not: { equals: "libart.so" } } }, hooks: ["write"] }],
      });

      expect(warnSpy.mock.calls.map((call) => String(call[0]))).toEqual([
        "Early hooking enabled for high-frequency libc function 'write' in 'libc.so' with a callerFilter that only excludes callers ('not'). This can cause deadlocks or ANRs (Application Not Responding) during app bootstrap. Specify a callerFilter for the callers to record, e.g. { equals: libapp.so }.",
      ]);
    });

    it("does not warn when installEarly is true on a high-frequency libc function with a callerFilter", () => {
      normalizeNative({
        hookCollections: [{ module: "libc.so", settings: { installEarly: true, callerFilter: { equals: "libapp.so" } }, hooks: ["open"] }],
      });

      expect(warnSpy).not.toHaveBeenCalled();
    });

    it("does not warn when installEarly is false on a high-frequency libc function without callerFilter and no stack traces", () => {
      normalizeNative({ hookCollections: [{ module: "libc.so", settings: { installEarly: false }, hooks: ["open"] }] });

      expect(warnSpy).not.toHaveBeenCalled();
    });
  });
});

describe("isLibcModule()", () => {
  it("matches libc.so on Android", () => {
    expect(["libc.so", "libc", "LIBC.SO"].filter((name) => isLibcModule(name, "android"))).toEqual(["libc.so", "libc", "LIBC.SO"]);
    expect(["libcustom.so", "libdl.so", "libsystem_c.dylib", "libSystem.B.dylib"].filter((name) => isLibcModule(name, "android"))).toEqual([]);
  });

  it("matches libSystem.B.dylib and the libsystem_*.dylib libraries on iOS", () => {
    const libSystem = ["libSystem.B.dylib", "libsystem_c.dylib", "libsystem_pthread.dylib", "libsystem_malloc.dylib", "libsystem_kernel.dylib"];
    expect(libSystem.filter((name) => isLibcModule(name, "ios"))).toEqual(libSystem);
    expect(["libc.so", "libdyld.dylib", "libsqlite3.dylib", "Foundation"].filter((name) => isLibcModule(name, "ios"))).toEqual([]);
  });

  it("matches the module that defines a C function in this process", () => {
    expect(["pthread_getspecific", "malloc", "read", "atoi"].map((name) => isLibcModule(moduleDefining(name).name))).toEqual([
      true,
      true,
      true,
      true,
    ]);
  });
});

describe("native hook checks on iOS", () => {
  let warnSpy: Mock;

  beforeEach(() => {
    warnSpy = spyOn(logger, "warn");
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  const warnings = () => warnSpy.mock.calls.map((call) => String(call[0]));
  const hooksOf = (module: string, hooks: InputNativeHookCollection["hooks"], settings?: InputNativeHookCollection["settings"]) =>
    normalizeNative({ hookCollections: [{ module, hooks, settings }] }, defaultSettings, "ios").map((hook) => hook.symbol);

  it("skips the pthread functions Frida's Interceptor uses in libsystem_pthread.dylib and libSystem.B.dylib", () => {
    expect(hooksOf("libsystem_pthread.dylib", ["pthread_getspecific", "pthread_setspecific", "pthread_mutex_lock"])).toEqual(["pthread_mutex_lock"]);
    expect(hooksOf("libSystem.B.dylib", ["pthread_getspecific"])).toEqual([]);
    expect(warnings()[0]).toBe(
      "Skipping hook for native function 'pthread_getspecific' from module 'libsystem_pthread.dylib': Frida's Interceptor uses it itself, so installing the hook hangs the app. This was measured on Android; on iOS the hook is skipped as a precaution.",
    );
  });

  it("doesn't match Android's libraries", () => {
    expect(hooksOf("libc.so", ["pthread_getspecific"])).toEqual(["pthread_getspecific"]);
    expect(warnings()).toEqual([]);
  });

  it("skips memset and clock_gettime under V8 only", () => {
    expect(hooksOf("libsystem_c.dylib", ["memset", "clock_gettime"])).toEqual(["memset", "clock_gettime"]);
    underRuntime("V8", () => {
      expect(hooksOf("libsystem_platform.dylib", ["memset"])).toEqual([]);
      expect(hooksOf("libsystem_c.dylib", ["clock_gettime"])).toEqual([]);
    });
  });

  it("blocks none of the Android-only functions", () => {
    expect(hooksOf("libdyld.dylib", ["dlopen"])).toEqual(["dlopen"]);
    expect(hooksOf("libsystem_c.dylib", ["dlopen"])).toEqual(["dlopen"]);
    const [sigprocmask] = normalizeNative(
      { hookCollections: [{ module: "libsystem_kernel.dylib", hooks: ["sigprocmask"], settings: { nativeStackTrace: true } }] },
      defaultSettings,
      "ios",
    );
    expect(sigprocmask.hookSettings.nativeStackTrace).toBe(true);
    underRuntime("V8", () => {
      const mmap = applyBlockedFunctions(
        {
          module: "libsystem_kernel.dylib",
          symbol: "mmap",
          hookSettings: { ...DEFAULT_HOOK_SETTINGS, nativeStackTrace: true, installEarly: true, callerFilter: { equals: "libapp.dylib" } },
          decoderSettings: DEFAULT_BASE_DECODER_SETTINGS,
        },
        "ios",
      );
      expect(mmap?.hookSettings.nativeStackTrace).toBe(true);
    });
    expect(warnings().filter((warning) => !warning.startsWith("Capturing stack traces"))).toEqual([]);
  });

  it("warns about stack traces on high-frequency functions of libSystem", () => {
    hooksOf("libsystem_malloc.dylib", ["malloc"], { nativeStackTrace: true });
    hooksOf("libsystem_kernel.dylib", ["read"]);
    hooksOf("libsqlite3.dylib", ["read"], { nativeStackTrace: true });
    expect(warnings()).toEqual([
      "Capturing stack traces on high-frequency libc function 'malloc' in 'libsystem_malloc.dylib' can cause recursive stack unwinding or crashes. Keep stack traces disabled for low-level functions.",
    ]);
  });
});

describe("native hook checks on this process's platform", () => {
  it("skips pthread_getspecific in the module that defines it", () => {
    const warnSpy = spyOn(logger, "warn");
    try {
      const module = moduleDefining("pthread_getspecific").name;
      const hooks = normalizeNative(
        { hookCollections: [{ module, hooks: ["pthread_getspecific", "pthread_mutex_lock"] }] },
        defaultSettings,
        CURRENT_PLATFORM,
      );
      expect(hooks.map((hook) => hook.symbol)).toEqual(["pthread_mutex_lock"]);
      expect(warnSpy.mock.calls.map((call) => String(call[0]))[0]).toMatch(
        `Skipping hook for native function 'pthread_getspecific' from module '${module}'`,
      );
    } finally {
      warnSpy.mockRestore();
    }
  });
});
