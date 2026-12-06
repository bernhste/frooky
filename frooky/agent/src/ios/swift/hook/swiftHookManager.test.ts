import Swift from "frida-swift-bridge";
import { FrookyAgent } from "../../../FrookyAgent";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../../../shared/defaultValues";
import { SwiftHookDeclaration, SwiftTypeKind } from "../../../shared/hook/hookDeclaration";
import { isWaiting, Resolution } from "../../../shared/hook/hookManager";
import { normalizeInputParams } from "../../../shared/inputParsing/inputDecodableTypes";
import { logger } from "../../../shared/logger";
import { PlatformStackTrace } from "../../../shared/platformStackTrace";
import { IosStackTrace } from "../../iosStackTrace";
import { HANG_TIMEOUT_MS, untilHooked, utf8Bytes } from "../../../shared/testSupport";
import { describeSwiftHook, SwiftHook } from "./swiftHook";
import { SwiftHookEvent } from "./swiftHookEvent";
import { SwiftHookManager } from "./swiftHookManager";

// The Swift types of the iOS target app (tests/target-apps/ios/value-passing), in its module MASTestApp
const TARGET_APP = "MASTestApp";
const SERVICE = `${TARGET_APP}.MastgSwiftService`;
const STRUCT = `${TARGET_APP}.MastgTest`;
const ENUM = `${TARGET_APP}.MastgDirection`;
// a struct in an enum in an enum, as CryptoKit's `Insecure.MD5`
const CHECKSUM = `${TARGET_APP}.MastgCrypto.Legacy.Checksum`;

const stackTrace: PlatformStackTrace = { build: () => ({ javaStackTrace: [], nativeStackTrace: [] }) };

function swiftHook(swiftKind: SwiftTypeKind, swiftType: string, method: string, overrides: Partial<SwiftHookDeclaration> = {}): SwiftHookDeclaration {
  return { swiftKind, swiftType, method, hookSettings: DEFAULT_HOOK_SETTINGS, decoderSettings: DEFAULT_BASE_DECODER_SETTINGS, ...overrides };
}

async function resultsOf<T>(resolutions: Resolution<T>[]): Promise<T[]> {
  return Promise.all(
    resolutions.map(async (resolution) => {
      const result = await resolution;
      if (isWaiting(result)) throw new Error("expected a result, not a hook that waits for its type");
      return result;
    }),
  );
}

// the hooks of one declaration, and the warnings resolving it logged
async function resolve(declaration: SwiftHookDeclaration): Promise<{ hooks: SwiftHook[] | null; warnings: string[] }> {
  const manager = new SwiftHookManager(stackTrace, {} as FrookyAgent);
  const warnSpy = spyOn(logger, "warn");
  try {
    const [hooks] = await resultsOf(await manager.resolveHooks([declaration]));
    return { hooks, warnings: warnSpy.mock.calls.map(([message]) => String(message)) };
  } finally {
    warnSpy.mockRestore();
  }
}

const targetsOf = (hooks: SwiftHook[] | null) => (hooks ?? []).map(describeSwiftHook).sort();

// A `Swift.String` of up to 15 ASCII bytes, inline in its two words, as the Swift calling convention passes it in two
// registers: the bytes, the count in bits 56-59 of the second word, and the flags immortal, ASCII and small
function smallString(text: string): [UInt64, UInt64] {
  const bytes = utf8Bytes(text);
  let first = 0n;
  let second = (0xen << 60n) | (BigInt(bytes.length) << 56n);
  bytes.forEach((byte, i) => {
    if (i < 8) first |= BigInt(byte) << BigInt(i * 8);
    else second |= BigInt(byte) << BigInt((i - 8) * 8);
  });
  return [uint64(first.toString()), uint64(second.toString())];
}

// Resolves and installs the hooks of `declaration`, calls `call` with the hooked method until one fires, and returns the
// events. The methods are called directly: those of structs and enums, and class methods, ignore the `self` register.
async function eventsOf(declaration: SwiftHookDeclaration, call: (address: NativePointer) => void): Promise<SwiftHookEvent[]> {
  const events: SwiftHookEvent[] = [];
  const agent = { addEventToLog: (event: SwiftHookEvent) => events.push(event) } as unknown as FrookyAgent;
  const manager = new SwiftHookManager(stackTrace, agent);
  const [hooks] = await resultsOf(await manager.resolveHooks([declaration]));
  expect(hooks!).toHaveLength(1);
  expect(manager.registerHooks(hooks!)).toBe(1);
  try {
    await untilHooked(
      () => call(hooks![0].address),
      () => events.length > 0,
    );
  } finally {
    manager.unregisterHooks(hooks!);
  }
  return events;
}

// above HANG_TIMEOUT_MS, so recordCalls() returns what it recorded instead of the test timing out
const RECORD_TEST_TIMEOUT_MS = HANG_TIMEOUT_MS + 10_000;

// An event as `<args> -> <return value>`, e.g. `value=127 -> 127`
function describeEvent(event: SwiftHookEvent): string {
  const args = (event.argsIn ?? []).map((arg) => `${arg.name ? `${arg.name}=` : ""}${JSON.stringify(arg.value)}`).join(", ");
  const stack = event.stackTrace?.nativeStackTrace.length ? " with a native stack trace" : "";
  return `${args} -> ${JSON.stringify(event.returnValue?.value)}${stack}`;
}

// Installs the hooks of `declarations` on `methodName`, with native stack traces as in the agent, and calls `call` with
// its address until a call is recorded or HANG_TIMEOUT_MS passed. Every hook records that call, so there is one event
// per hook. Returns the number of hooks, the events, sorted, and the errors and warnings logged meanwhile: compared as
// a whole, a failure shows which hook recorded what.
async function recordCalls(
  declarations: SwiftHookDeclaration[],
  methodName: string,
  call: (address: NativePointer) => void,
): Promise<{ hooks: number; events: string[]; logged: string[] }> {
  const events: SwiftHookEvent[] = [];
  const agent = { addEventToLog: (event: SwiftHookEvent) => events.push(event) } as unknown as FrookyAgent;
  const manager = new SwiftHookManager(IosStackTrace, agent);
  const hooks = (await resultsOf(await manager.resolveHooks(declarations)))
    .flat()
    .filter((hook): hook is SwiftHook => hook?.methodName === methodName);
  const logged: string[] = [];
  const errorSpy = spyOn(logger, "error");
  const warnSpy = spyOn(logger, "warn");
  try {
    manager.registerHooks(hooks);
    await untilHooked(
      () => call(hooks[0].address),
      () => events.length > 0,
    ).catch(() => undefined);
  } finally {
    manager.unregisterHooks(hooks);
    logged.push(...[...errorSpy.mock.calls, ...warnSpy.mock.calls].map(([message]) => String(message)));
    errorSpy.mockRestore();
    warnSpy.mockRestore();
  }
  return { hooks: hooks.length, events: events.map(describeEvent).sort(), logged };
}

describe("SwiftHookManager", () => {
  it("runs in the target app, whose Swift types the tests hook (FRIDA_TEST_APP=value_passing.frooky.target.app)", () => {
    expect(Swift.available).toBe(true);
    expect(Process.findModuleByName(TARGET_APP)).not.toBeNull();
  });

  describe("resolveHooks()", () => {
    it("resolves every overload of a class's method by its name, from the class's vtable", async () => {
      const { hooks } = await resolve(swiftHook("class", "MastgSwiftService", "greet"));

      expect(targetsOf(hooks)).toEqual([`${SERVICE}.greet(_:)`, `${SERVICE}.greet(_:times:)`]);
      for (const hook of hooks!) {
        expect([hook.swiftType, hook.swiftKind, hook.methodName, hook.isStatic]).toEqual([SERVICE, "class", "greet", false]);
        expect(hook.methodSymbol.startsWith(`${SERVICE}.greet(`)).toBeTruthy();
        expect(String(hook.mangledSymbol)).toMatch(/^\$s10MASTestApp17MastgSwiftServiceC5greet/);
        expect(hook.returns?.type).toBe("Swift.String");
      }
    });

    it("selects the overload with the declared argument labels, and names the arguments by them", async () => {
      const { hooks } = await resolve(swiftHook("class", "MastgSwiftService", "greet(_:times:)"));

      expect(targetsOf(hooks)).toEqual([`${SERVICE}.greet(_:times:)`]);
      expect(hooks![0].params.map((param) => [param.type, param.name])).toEqual([
        ["Swift.String", undefined],
        ["Swift.Int", "times"],
      ]);
    });

    it("finds a type by its module-qualified name, and a class method as static", async () => {
      const manager = new SwiftHookManager(stackTrace, {} as FrookyAgent);

      const [version, authenticate] = await resultsOf(
        await manager.resolveHooks([swiftHook("class", SERVICE, "version"), swiftHook("class", SERVICE, "authenticate(user:password:)")]),
      );

      expect(version!.map((hook) => [describeSwiftHook(hook), hook.isStatic, hook.params.length, hook.returns?.type])).toEqual([
        [`${SERVICE}.version()`, true, 0, "Swift.Int"],
      ]);
      expect(authenticate![0].params.map((param) => [param.type, param.name])).toEqual([
        ["Swift.String", "user"],
        ["Swift.String", "password"],
      ]);
      expect(authenticate![0].returns?.type).toBe("Swift.Bool");
    });

    it("finds the static methods of a struct by their symbols", async () => {
      const { hooks } = await resolve(swiftHook("struct", "MastgTest", "passInt32"));

      expect(hooks!.map((hook) => [describeSwiftHook(hook), hook.swiftKind, hook.isStatic, hook.returns?.type])).toEqual([
        [`${STRUCT}.passInt32(_:)`, "struct", true, "Swift.Int32"],
      ]);
      expect(hooks![0].params.map((param) => param.type)).toEqual(["Swift.Int32"]);
      expect(String(hooks![0].mangledSymbol)).toMatch(/^\$s10MASTestApp9MastgTestV9passInt32/);
    });

    it("finds the static and instance methods of an enum", async () => {
      const manager = new SwiftHookManager(stackTrace, {} as FrookyAgent);

      const [named, turnedRight] = await resultsOf(
        await manager.resolveHooks([swiftHook("enum", "MastgDirection", "named(_:)"), swiftHook("enum", "MastgDirection", "turnedRight()")]),
      );

      expect(named!.map((hook) => [describeSwiftHook(hook), hook.isStatic, hook.returns?.type])).toEqual([[`${ENUM}.named(_:)`, true, ENUM]]);
      expect(turnedRight!.map((hook) => [describeSwiftHook(hook), hook.isStatic, hook.params.length])).toEqual([[`${ENUM}.turnedRight()`, false, 0]]);
    });

    it("finds a final method, which isn't in the vtable, by its mangled symbol only, also with the Mach-O `_`", async () => {
      const byName = await resolve(swiftHook("class", "MastgSwiftService", "token"));
      const bySymbol = await resolve(swiftHook("class", "MastgSwiftService", "$s10MASTestApp17MastgSwiftServiceC5tokenSSyF"));
      const byPrefixedSymbol = await resolve(swiftHook("class", "MastgSwiftService", "_$s10MASTestApp17MastgSwiftServiceC5tokenSSyF"));

      expect(byName.hooks).toBeNull();
      expect(byName.warnings).toEqual([`No hookable method of Swift class 'MastgSwiftService' matches token`]);
      expect(bySymbol.hooks!.map((hook) => [describeSwiftHook(hook), hook.mangledSymbol, hook.returns?.type])).toEqual([
        [`${SERVICE}.token()`, "$s10MASTestApp17MastgSwiftServiceC5tokenSSyF", "Swift.String"],
      ]);
      expect(byPrefixedSymbol.hooks![0].address).toEqual(bySymbol.hooks![0].address);
    });

    it("resolves a struct's method by the mangled symbol of its hook by name", async () => {
      const byName = await resolve(swiftHook("struct", "MastgTest", "passString"));
      const mangledSymbol = byName.hooks![0].mangledSymbol!;

      const bySymbol = await resolve(swiftHook("struct", "MastgTest", mangledSymbol));

      expect(targetsOf(bySymbol.hooks)).toEqual([`${STRUCT}.passString(_:)`]);
      expect(bySymbol.hooks![0].address).toEqual(byName.hooks![0].address);
    });

    it("finds a nested type by its qualified name or its end, and names it by its qualified name", async () => {
      const declaredNames = [CHECKSUM, "MastgCrypto.Legacy.Checksum", "Legacy.Checksum", "Checksum"];

      const resolved: string[][] = [];
      for (const name of declaredNames) resolved.push(targetsOf((await resolve(swiftHook("struct", name, "of"))).hooks));

      expect(resolved).toEqual(declaredNames.map(() => [`${CHECKSUM}.of(_:)`]));
    });

    it("finds a method of a nested type by its mangled symbol", async () => {
      const byName = await resolve(swiftHook("struct", "Legacy.Checksum", "of"));

      const bySymbol = await resolve(swiftHook("struct", "Legacy.Checksum", byName.hooks![0].mangledSymbol!));

      expect(targetsOf(bySymbol.hooks)).toEqual([`${CHECKSUM}.of(_:)`]);
      expect(bySymbol.hooks![0].address).toEqual(byName.hooks![0].address);
    });

    // The methods of Apple's frameworks are exported, so they are found without the framework's symbol table. These
    // are the APIs of docs/examples/ios/swift/api_examples.yaml.
    it("finds CryptoKit.SymmetricKey.init(size:) of Apple's CryptoKit, with its types", async () => {
      const { hooks } = await resolve(swiftHook("struct", "CryptoKit.SymmetricKey", "init(size:)"));

      expect(hooks!.map((hook) => [describeSwiftHook(hook), hook.isStatic, hook.returns?.type])).toEqual([
        ["CryptoKit.SymmetricKey.init(size:)", false, "CryptoKit.SymmetricKey"],
      ]);
      expect(hooks![0].params.map((param) => [param.type, param.name])).toEqual([["CryptoKit.SymmetricKeySize", "size"]]);
    });

    // the demangled names of Apple's methods have ownership (`__shared`) and generic types (`Swift.Optional<...>`)
    it("finds Foundation.URL.init(string:), and skips it: the Swift bridge can't parse its demangled name", async () => {
      const { hooks, warnings } = await resolve(swiftHook("struct", "Foundation.URL", "init(string:)"));

      expect(hooks).toBeNull();
      expect(warnings).toContain(
        "Skipping 'Foundation.URL.init(string: __shared Swift.String) -> Swift.Optional<Foundation.URL>': the Swift bridge can't map the types of its arguments or return value, e.g. arrays or generic types",
      );
    });

    it("finds init() and finalize() of the nested struct CryptoKit.Insecure.MD5, and skips them: their types are nested", async () => {
      const init = await resolve(swiftHook("struct", "Insecure.MD5", "init()"));
      const finalize = await resolve(swiftHook("struct", "Insecure.MD5", "finalize"));

      expect([init.hooks, finalize.hooks]).toEqual([null, null]);
      expect(init.warnings).toContain(
        "Skipping 'CryptoKit.Insecure.MD5.init() -> CryptoKit.Insecure.MD5': the Swift bridge can't map its type 'CryptoKit.Insecure.MD5', e.g. an Objective-C class imported into Swift",
      );
      expect(finalize.warnings).toContain(
        "Skipping 'CryptoKit.Insecure.MD5.finalize() -> CryptoKit.Insecure.MD5Digest': the Swift bridge can't map its type 'CryptoKit.Insecure.MD5Digest', e.g. an Objective-C class imported into Swift",
      );
    });

    it("finds Foundation.Data.write(to:options:), and skips it: the Swift bridge can't parse its demangled name", async () => {
      const { hooks, warnings } = await resolve(swiftHook("struct", "Foundation.Data", "write(to:options:)"));

      expect(hooks).toBeNull();
      expect(warnings).toContain(
        "Skipping 'Foundation.Data.write(to: Foundation.URL, options: __C.NSDataWritingOptions) throws -> ()': the Swift bridge can't map the types of its arguments or return value, e.g. arrays or generic types",
      );
    });

    it("finds Foundation.Date.init(timeIntervalSinceNow:), and skips it: the Swift bridge reads its Double from the wrong register", async () => {
      const { hooks, warnings } = await resolve(swiftHook("struct", "Foundation.Date", "init(timeIntervalSinceNow:)"));

      expect(hooks).toBeNull();
      expect(warnings).toContain(
        "Skipping 'Foundation.Date.init(timeIntervalSinceNow: Swift.Double) -> Foundation.Date': the Swift bridge reads its 'Swift.Double' from the wrong register, as it doesn't map floating-point types yet",
      );
    });

    it("skips a method whose arguments the Swift bridge can't map, e.g. an array", async () => {
      const { hooks, warnings } = await resolve(swiftHook("struct", "MastgTest", "passList"));

      expect(hooks).toBeNull();
      expect(warnings.join("\n")).toMatch("the Swift bridge can't map the types of its arguments");
    });

    it("skips a method with a type the Swift bridge can't map, e.g. an Objective-C class", async () => {
      const { hooks, warnings } = await resolve(swiftHook("struct", "MastgTest", "passDecimalNumber"));

      expect(hooks).toBeNull();
      expect(warnings.join("\n")).toMatch("the Swift bridge can't map its type '__C.NSDecimalNumber'");
    });

    it("skips a method with a floating-point type, which the Swift bridge reads from the integer registers", async () => {
      const { hooks, warnings } = await resolve(swiftHook("struct", "MastgTest", "passDouble"));

      expect(hooks).toBeNull();
      expect(warnings.join("\n")).toMatch("the Swift bridge reads its 'Swift.Double' from the wrong register");
    });

    it("skips a method with a nested type, which the Swift bridge knows by its module and name only", async () => {
      const { hooks, warnings } = await resolve(swiftHook("struct", "MastgTest", "passEnum"));

      expect(hooks).toBeNull();
      expect(warnings.join("\n")).toMatch("the Swift bridge can't map its type 'MASTestApp.MastgTest.Direction'");
    });

    it("skips a method with another number of params than it takes", async () => {
      const params = normalizeInputParams(
        [
          ["Swift.Int32", "a"],
          ["Swift.Int32", "b"],
        ],
        DEFAULT_DECODER_SETTINGS,
      );

      const { hooks, warnings } = await resolve(swiftHook("struct", "MastgTest", "passInt32", { params }));

      expect(hooks).toBeNull();
      expect(warnings[0]).toContain("2 params declared, but the method takes 1 (without self)");
    });

    it("waits for a type that isn't loaded, and warns that types of modules loaded later aren't found", async () => {
      const manager = new SwiftHookManager(stackTrace, {} as FrookyAgent);
      const warnSpy = spyOn(logger, "warn");

      const [resolution] = await manager.resolveHooks([swiftHook("class", "FrookyTypeThatIsNeverLoaded", "anything")]);
      const messages = warnSpy.mock.calls.map(([message]) => String(message));
      warnSpy.mockRestore();

      expect(isWaiting(await resolution)).toBeTruthy();
      expect(messages).toEqual([
        "No loaded Swift class matches 'FrookyTypeThatIsNeverLoaded': check its name. frooky finds the Swift types of the modules loaded when it starts, not yet those of modules the app loads later, so its hooks stay waiting.",
      ]);
    });
  });

  // each test hooks another method: attaching to a method again after a detach can take a long time to be committed
  describe("events", () => {
    it("decodes the argument and return value of a struct's static method, without hashCode", async () => {
      const events = await eventsOf(swiftHook("struct", "MastgTest", "passInt32"), (address) =>
        new NativeFunction(address, "int", ["int"])(2147483647),
      );

      const event = events[0];
      expect([event.swiftType, event.swiftKind, event.method]).toEqual([STRUCT, "struct", "passInt32"]);
      expect(event.argsIn!.map((arg) => [arg.type, arg.value])).toEqual([["Swift.Int32", 2147483647]]);
      expect(event.returnValue!.value).toBe(2147483647);
      expect(event.hashCode).toBeUndefined();
    });

    it("decodes a Swift.String argument and return value", async () => {
      const events = await eventsOf(swiftHook("struct", "MastgTest", "passString"), (address) =>
        new NativeFunction(address, ["uint64", "uint64"], ["uint64", "uint64"])(...smallString("Welcome OWASP")),
      );

      expect(events[0].argsIn!.map((arg) => [arg.type, arg.value])).toEqual([["Swift.String", "Welcome OWASP"]]);
      expect(events[0].returnValue!.value).toBe("Welcome OWASP");
    });

    it("decodes the argument and return value of a static method of a nested type", async () => {
      const events = await eventsOf(swiftHook("struct", "Legacy.Checksum", "of"), (address) =>
        new NativeFunction(address, "int64", ["uint64", "uint64"])(...smallString("frooky")),
      );

      const event = events[0];
      expect([event.swiftType, event.swiftKind, event.method]).toEqual([CHECKSUM, "struct", "of"]);
      expect(event.argsIn!.map((arg) => [arg.type, arg.value])).toEqual([["Swift.String", "frooky"]]);
      // h = h * 31 + byte over the UTF-8 bytes of "frooky"
      expect(event.returnValue).toEqual({ type: "Swift.Int", value: "3028871706" });
    });

    // the bridge's Interceptor looks up the symbol of the address again, which it doesn't find for a framework's method
    it("doesn't install a hook on CryptoKit.SymmetricKey.init(size:): the Swift bridge doesn't find the symbol of its address", async () => {
      const manager = new SwiftHookManager(stackTrace, {} as FrookyAgent);
      const [hooks] = await resultsOf(await manager.resolveHooks([swiftHook("struct", "CryptoKit.SymmetricKey", "init(size:)")]));
      const warnSpy = spyOn(logger, "warn");
      let installed: number;
      let warnings: string[];
      try {
        installed = manager.registerHooks(hooks!);
        warnings = warnSpy.mock.calls.map(([message]) => String(message));
      } finally {
        warnSpy.mockRestore();
        manager.unregisterHooks(hooks!);
      }

      expect(installed).toBe(0);
      expect(warnings).toEqual([
        `Failed to hook CryptoKit.SymmetricKey.init(size:) (CryptoKit.SymmetricKey.init(size: CryptoKit.SymmetricKeySize) -> CryptoKit.SymmetricKey): Error: Can't find symbol at ${hooks![0].address}`,
      ]);
    });

    it("records a class method without hashCode, with a 64-bit Int as a decimal string", async () => {
      const events = await eventsOf(swiftHook("class", "MastgSwiftService", "version"), (address) => new NativeFunction(address, "int64", [])());

      expect(events[0].hashCode).toBeUndefined();
      expect(events[0].returnValue).toEqual({ type: "Swift.Int", value: "2" });
    });

    it("lists the other hooks on the same method, and records nothing once they are unregistered", async () => {
      const events: SwiftHookEvent[] = [];
      const agent = { addEventToLog: (event: SwiftHookEvent) => events.push(event) } as unknown as FrookyAgent;
      const manager = new SwiftHookManager(stackTrace, agent);
      const [[first], [second]] = (await resultsOf(
        await manager.resolveHooks([swiftHook("struct", "MastgTest", "passInt16"), swiftHook("struct", STRUCT, "passInt16(_:)")]),
      )) as SwiftHook[][];
      const passInt16 = new NativeFunction(first.address, "int16", ["int16"]);

      expect(manager.registerHooks([first, second])).toBe(2);
      try {
        expect(manager.otherHooksOnSameFunction(first)).toEqual([second]);
        expect(manager.describeInstalledHook(second)).toBe(`${STRUCT}.passInt16(_:)`);
        await untilHooked(
          () => passInt16(7),
          () => events.length >= 2,
        );
      } finally {
        manager.unregisterHooks([first, second]);
      }
      events.length = 0;
      expect(passInt16(7)).toBe(7);

      expect(events).toHaveLength(0);
      expect(manager.otherHooksOnSameFunction(first)).toEqual([]);
      expect(manager.describeInstalledHook(first)).toBeUndefined();
    });

    it(
      "records a call once per hook when three hooks attach to the method",
      async () => {
        const recorded = await recordCalls(
          [swiftHook("struct", "MastgTest", "passBool"), swiftHook("struct", "MastgTest", "passBool(_:)"), swiftHook("struct", STRUCT, "passBool")],
          "passBool",
          (address) => new NativeFunction(address, "bool", ["bool"])(1),
        );

        expect(recorded).toEqual({ hooks: 3, events: Array(3).fill("true -> true"), logged: [] });
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "records a call that matches the argFilter of a declared param",
      async () => {
        const params = normalizeInputParams([{ type: "Int8", name: "value", argFilter: ["> 100"] }], DEFAULT_DECODER_SETTINGS);

        const recorded = await recordCalls([swiftHook("struct", "MastgTest", "passInt8(_:)", { params })], "passInt8", (address) =>
          new NativeFunction(address, "int8", ["int8"])(127),
        );

        expect(recorded).toEqual({ hooks: 1, events: ["value=127 -> 127"], logged: [] });
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "records a call once per hook: by name, by a pattern with native stack traces, and with an argFilter",
      async () => {
        const params = normalizeInputParams([{ type: "Int64", name: "value", argFilter: ["> 100"] }], DEFAULT_DECODER_SETTINGS);
        const withStackTrace = { ...DEFAULT_HOOK_SETTINGS, nativeStackTrace: true, maxStackFrames: 4 };

        const recorded = await recordCalls(
          [
            swiftHook("struct", "MastgTest", "passInt64"),
            swiftHook("struct", "MastgTest", "passInt*", { hookSettings: withStackTrace }),
            swiftHook("struct", "MastgTest", "passInt64(_:)", { params }),
          ],
          "passInt64",
          (address) => new NativeFunction(address, "int64", ["int64"])(int64("9223372036854775807")),
        );

        const value = '"9223372036854775807"';
        expect(recorded).toEqual({
          hooks: 3,
          events: [`${value} -> ${value}`, `${value} -> ${value} with a native stack trace`, `value=${value} -> ${value}`].sort(),
          logged: [],
        });
      },
      RECORD_TEST_TIMEOUT_MS,
    );
  });
});
