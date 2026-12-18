import { Param } from "../decoders/decodable";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../defaultValues";
import { ArgFilter, FrookySettings, HookSettings } from "../frookySettings";
import { isObjcHookCollection } from "../inputParsing/inputObjcHookCollection";
import { logger } from "../logger";
import {
  COLLECTION_KINDS,
  describeLookupName,
  dropInvalidArgFilters,
  dropInvalidCallerFilters,
  normalizeKindHooks,
  sanitizeHookSettings,
  SupportedHookSettings,
} from "./hookKind";

const defaultSettings: FrookySettings = {
  hookSettings: { ...DEFAULT_HOOK_SETTINGS },
  decoderSettings: { ...DEFAULT_BASE_DECODER_SETTINGS },
};

describe("COLLECTION_KINDS", () => {
  it("identifies each hook collection kind by its predicate", () => {
    const identify = (collection: object) => COLLECTION_KINDS.find((kind) => kind.isCollection(collection))?.kind;

    expect(identify({ javaClass: "com.example.Foo", hooks: [] })).toBe("java");
    expect(identify({ objcClass: "NSUserDefaults", hooks: [] })).toBe("objc");
    expect(identify({ swiftClass: "MyApp.Service", hooks: [] })).toBe("swift");
    expect(identify({ swiftStruct: "MyApp.Model", hooks: [] })).toBe("swift");
    expect(identify({ swiftEnum: "MyApp.State", hooks: [] })).toBe("swift");
    expect(identify({ module: "libc.so", hooks: [] })).toBe("native");
    expect(identify({})).toBeUndefined();
  });
});

describe("describeLookupName()", () => {
  it("quotes exact names and marks wildcard patterns with 'matching'", () => {
    expect(describeLookupName("NSUserDefaults")).toBe("'NSUserDefaults'");
    expect(describeLookupName("NSURL*")).toBe("matching 'NSURL*'");
  });
});

describe("sanitizeHookSettings()", () => {
  let warnSpy: Mock;

  beforeEach(() => {
    warnSpy = spyOn(logger, "warn");
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  const javaSupported: SupportedHookSettings = {
    maxStackFrames: true,
    nativeStackTrace: false,
    javaStackTrace: true,
    callerFilter: true,
    early: false,
  };

  function hookWith(overrides: Partial<HookSettings> = {}): { method: string; hookSettings: HookSettings } {
    return { method: "run", hookSettings: { ...DEFAULT_HOOK_SETTINGS, ...overrides } };
  }

  it("warns once per setting, kind and hook file and resets every affected hook", () => {
    const sanitized = sanitizeHookSettings(
      [hookWith({ early: true, nativeStackTrace: true, javaStackTrace: true }), hookWith({ early: true, nativeStackTrace: true })],
      "Java",
      javaSupported,
      "hooks.yaml",
    );

    expect(warnSpy.mock.calls.map((call) => String(call[0]))).toEqual([
      "Ignoring 'nativeStackTrace: true' on Java hooks of hooks.yaml: Java hooks have no native call context",
      "Ignoring 'early: true' on Java hooks of hooks.yaml: only native hooks on Android wait for targetReady",
    ]);
    expect(sanitized.map((hook) => hook.hookSettings)).toEqual([{ ...DEFAULT_HOOK_SETTINGS, javaStackTrace: true }, DEFAULT_HOOK_SETTINGS]);
  });

  it("does not warn when hooks are empty or only supported settings are enabled", () => {
    expect(sanitizeHookSettings([], "Java", javaSupported, "hooks.yaml")).toEqual([]);
    const supported = [hookWith({ javaStackTrace: true, maxStackFrames: 12, callerFilter: { startsWith: "com.app." } })];
    expect(sanitizeHookSettings(supported, "Java", javaSupported, "hooks.yaml")).toEqual(supported);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("drops the hooks with an invalid callerFilter and warns once per filter", () => {
    const valid = hookWith({ callerFilter: { matches: "org.owasp.*" } });
    const invalid = hookWith({ callerFilter: { not: { matches: "org.owasp.**" } } });

    expect(dropInvalidCallerFilters([valid, invalid, invalid, hookWith()], "Java", "hooks.yaml")).toEqual([valid, hookWith()]);
    const messages = warnSpy.mock.calls.map(([message]) => message as string);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('Skipping the Java hooks of hooks.yaml with the invalid callerFilter {"not":{"matches":"org.owasp.**"}}');
  });

  it("drops the hooks with an invalid argFilter, in params and in overloads", () => {
    const params = (argFilter?: ArgFilter): Param[] => [{ type: "int", direction: "in", settings: { ...DEFAULT_DECODER_SETTINGS, argFilter } }];
    const valid = [{ symbol: "a" }, { symbol: "b", params: params({ min: 1, max: 1 }) }, { method: "c", overloads: [{ params: params() }] }];
    const invalid = [
      { symbol: "d", params: params({ min: 2, max: 1 }) },
      { method: "e", overloads: [{ params: params() }, { params: params({ matches: "(?i)text" }) }] },
    ];

    expect(dropInvalidArgFilters([...valid, ...invalid], "native", "hooks.yaml")).toEqual(valid);
    const messages = warnSpy.mock.calls.map(([message]) => message as string);
    expect(messages).toHaveLength(2);
    expect(messages[0]).toBe('Skipping a native hook of hooks.yaml with the invalid argFilter {"min":2,"max":1}: min 2 is greater than max 1');
    expect(messages[1]).toContain('with the invalid argFilter {"matches":"(?i)text"}: ');
  });

  it("filters matching collections, merges settings, sanitizes once and runs finalizeHook in normalizeKindHooks()", () => {
    const finalized: HookSettings[] = [];
    const result = normalizeKindHooks(
      {
        name: "Objective-C",
        isCollection: isObjcHookCollection,
        supportedSettings: { maxStackFrames: true, nativeStackTrace: true, javaStackTrace: false, callerFilter: true, early: false },
        normalizeCollection: (collection, { hookSettings }) => collection.hooks.map((hook) => ({ method: String(hook), hookSettings })),
        finalizeHook: (hook) => {
          finalized.push(hook.hookSettings);
          return hook;
        },
      },
      {
        hookCollections: [
          { module: "libc.so", hooks: ["atoi"] },
          { objcClass: "NSURL", hookSettings: { javaStackTrace: true, early: true }, hooks: ["-init", "-path"] },
        ],
      },
      defaultSettings,
      "ios.yaml",
    );

    expect(warnSpy.mock.calls.map((call) => String(call[0]))).toEqual([
      "Ignoring 'javaStackTrace: true' on Objective-C hooks of ios.yaml: iOS has no Java runtime",
      "Ignoring 'early: true' on Objective-C hooks of ios.yaml: only native hooks on Android wait for targetReady",
    ]);
    expect(result).toEqual([
      { method: "-init", hookSettings: DEFAULT_HOOK_SETTINGS },
      { method: "-path", hookSettings: DEFAULT_HOOK_SETTINGS },
    ]);
    expect(finalized).toEqual([DEFAULT_HOOK_SETTINGS, DEFAULT_HOOK_SETTINGS]);
  });
});
