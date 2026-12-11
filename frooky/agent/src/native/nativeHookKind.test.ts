import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../shared/defaultValues";
import { InputFrookyConfig } from "../shared/frookyConfig";
import { FrookySettings } from "../shared/frookySettings";
import { normalizeKindHooks } from "../shared/hook/hookKind";
import { logger } from "../shared/logger";
import { PlatformStackTrace } from "../shared/platformStackTrace";
import { nativeHookKind } from "./nativeHookKind";

const fakeStackTrace: PlatformStackTrace = { build: () => ({ javaStackTrace: [], nativeStackTrace: [] }) };
const defaultSettings: FrookySettings = {
  hookSettings: { ...DEFAULT_HOOK_SETTINGS },
  decoderSettings: { ...DEFAULT_BASE_DECODER_SETTINGS },
};

describe("nativeHookKind()", () => {
  let warnSpy: Mock;
  let infoSpy: Mock;

  beforeEach(() => {
    warnSpy = spyOn(logger, "warn");
    infoSpy = spyOn(logger, "info");
  });

  afterEach(() => {
    warnSpy.mockRestore();
    infoSpy.mockRestore();
  });

  it("describes symbol, offset and wildcard module declarations", () => {
    const kind = nativeHookKind(fakeStackTrace, "android");
    const bySymbol = {
      module: "libssl.so",
      symbol: "SSL_write",
      hookSettings: DEFAULT_HOOK_SETTINGS,
      decoderSettings: DEFAULT_BASE_DECODER_SETTINGS,
    };
    const byOffset = {
      module: "libssl*.so",
      offset: "0x1a2b4",
      hookSettings: DEFAULT_HOOK_SETTINGS,
      decoderSettings: DEFAULT_BASE_DECODER_SETTINGS,
    };

    expect(kind.describeTarget(bySymbol)).toBe("libssl.so!SSL_write");
    expect(kind.describeTarget(byOffset)).toBe("libssl*.so+0x1a2b4");
    expect(kind.lookupKey(bySymbol)).toBe("libssl.so");
    expect(kind.describeLookup(bySymbol)).toBe("Module 'libssl.so'");
    expect(kind.describeLookup(byOffset)).toBe("Module matching 'libssl*.so'");
  });

  it("keeps early and javaStackTrace on Android native hooks", () => {
    const kind = nativeHookKind(fakeStackTrace, "android");
    const config: InputFrookyConfig = {
      hookCollections: [{ module: "libapp.so", hookSettings: { early: true, javaStackTrace: true, nativeStackTrace: true }, hooks: ["run"] }],
    };

    const [hook] = normalizeKindHooks(kind, config, defaultSettings, "hooks.yaml");

    expect(hook.hookSettings).toEqual({ ...DEFAULT_HOOK_SETTINGS, early: true, javaStackTrace: true, nativeStackTrace: true });
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("warns once per file and resets javaStackTrace and early on iOS native hooks before libc checks", () => {
    const kind = nativeHookKind(fakeStackTrace, "ios");
    const config: InputFrookyConfig = {
      hookCollections: [{ module: "libsystem_kernel.dylib", hookSettings: { early: true, javaStackTrace: true }, hooks: ["read", "open"] }],
    };

    const hooks = normalizeKindHooks(kind, config, defaultSettings, "ios.yaml");

    expect(hooks.map((hook) => hook.hookSettings)).toEqual([DEFAULT_HOOK_SETTINGS, DEFAULT_HOOK_SETTINGS]);
    expect(warnSpy.mock.calls.map((call) => String(call[0]))).toEqual([
      "Ignoring 'javaStackTrace: true' on native hooks of ios.yaml: iOS has no Java runtime",
      "Ignoring 'early: true' on native hooks of ios.yaml: only native hooks on Android wait for targetReady",
    ]);
    expect(infoSpy).not.toHaveBeenCalled();
  });
});
