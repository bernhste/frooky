// before frida-swift-bridge, whose lib/macho.js runs at import time
import "../swiftBridgeWorkarounds";
import Swift from "frida-swift-bridge";
import { FrookyAgent } from "../../../FrookyAgent";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../../../shared/defaultValues";
import { SwiftHookDeclaration, SwiftTypeKind } from "../../../shared/hook/hookDeclaration";
import { isWaiting, Resolution } from "../../../shared/hook/hookManager";
import { normalizeInputParams } from "../../../shared/inputParsing/inputDecodableTypes";
import { logger } from "../../../shared/logger";
import { PlatformStackTrace } from "../../../shared/platformStackTrace";
import { IosStackTrace } from "../../iosStackTrace";
import { exactName, HANG_TIMEOUT_MS, untilHooked, utf8Bytes } from "../../../shared/testSupport";
import { unloadedSwiftFramework, within } from "../../testModules";
import { SwiftValueLocation } from "../swiftArgLocator";
import { describeSwiftHook, SwiftHook } from "./swiftHook";
import { SwiftHookEvent } from "./swiftHookEvent";
import { SwiftHookManager, typeNameSuffixes } from "./swiftHookManager";

// The Swift types of the iOS target app (tests/target-apps/ios/value-passing), in its module MASTestApp
const TARGET_APP = "MASTestApp";
const SERVICE = `${TARGET_APP}.MastgSwiftService`;
const STRUCT = `${TARGET_APP}.MastgTest`;
const ENUM = `${TARGET_APP}.MastgDirection`;
// a struct in an enum in an enum, as CryptoKit's `Insecure.MD5`
const CHECKSUM = `${TARGET_APP}.MastgCrypto.Legacy.Checksum`;
// the type catalog of the Swift ABI probe, whose `call...` functions call its methods with real values
const CATALOG = `${TARGET_APP}.MastgAbiCatalog`;
// int(1) to int(5) of MastgAbiCatalog, 0x0A0A0A0A0A0A0A01 to ...05
const CATALOG_INT_1 = "723401728380766721";
const CATALOG_INTS = [1, 2, 3, 4, 5].map((k) => (723401728380766720n + BigInt(k)).toString());
// the Swift APIs of Apple's frameworks and the value types the target app calls, see its MastgSwiftApis
const SWIFT_APIS = `${TARGET_APP}.MastgSwiftApis`;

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

// Locations of the hooks' values: an integer of `size` bytes in an x register, a Double in a d register, an address in
// an x register
const int = (size: number, n: number): SwiftValueLocation => ({
  kind: "registers",
  size,
  parts: [{ register: { x: n }, offset: 0, byteLength: size }],
});
const d = (n: number): SwiftValueLocation => ({
  kind: "registers",
  size: 8,
  parts: [{ register: { fp: n, byteLength: 8 }, offset: 0, byteLength: 8 }],
});
const address = (n: number): SwiftValueLocation => ({ kind: "address", register: n });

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
async function eventsOf(
  declaration: SwiftHookDeclaration,
  call: (address: NativePointer) => void,
  recorded: (events: SwiftHookEvent[]) => boolean = (events) => events.length > 0,
): Promise<SwiftHookEvent[]> {
  const events: SwiftHookEvent[] = [];
  const agent = { addEventToLog: (event: SwiftHookEvent) => events.push(event) } as unknown as FrookyAgent;
  const manager = new SwiftHookManager(stackTrace, agent);
  // every overload the declaration matches, e.g. Data.init(base64Encoded:options:) of a String and of a Data
  const warnSpy = spyOn(logger, "warn");
  let hooks: SwiftHook[] | null;
  // what frooky warned about, e.g. a skipped method and why; read before mockRestore() clears it
  let warnings: string[];
  try {
    [hooks] = await resultsOf(await manager.resolveHooks([declaration]));
  } finally {
    warnings = warnSpy.mock.calls.map(([message]) => String(message));
    warnSpy.mockRestore();
  }
  if (!hooks?.length) {
    throw new Error(`${declaration.swiftType} ${declaration.method} resolved to no hook: ${JSON.stringify(warnings)}`);
  }
  expect(manager.registerHooks(hooks)).toBe(hooks.length);
  try {
    await untilHooked(
      () => call(hooks[0].address),
      () => recorded(events),
    );
  } finally {
    manager.unregisterHooks(hooks);
  }
  return events;
}

// A `call...` function of the app without arguments, which calls a function with values the compiler puts where the
// Swift calling convention says, e.g. `callPair32` of MastgAbiCatalog
async function appCaller(type: string, name: string): Promise<() => void> {
  const [caller] = (await resolve(swiftHook("enum", type, name))).hooks!;
  const call = new NativeFunction(caller.address, "int64", []);
  return () => call();
}

// The events of `declaration` when the app's callers of `callerType` call the hooked function, one event per caller,
// in their order
async function eventsOfCallers(declaration: SwiftHookDeclaration, callerNames: string[], callerType = CATALOG): Promise<SwiftHookEvent[]> {
  // one after the other: resolve() spies on logger.warn, and overlapping spies restored out of order leave a no-op
  // mock in its place for the rest of the run
  const callers: (() => void)[] = [];
  for (const name of callerNames) callers.push(await appCaller(callerType, name));
  const events = await eventsOf(
    declaration,
    () => callers.forEach((call) => call()),
    (events) => events.length >= callerNames.length,
  );
  // a call before the hook was committed isn't recorded: the last round is whole
  return events.slice(-callerNames.length);
}

// The events of an API of Apple's frameworks, which the system calls too, until `recorded` finds the call of the app's
// caller among them
async function eventsOfApi(
  declaration: SwiftHookDeclaration,
  callerName: string,
  recorded: (event: SwiftHookEvent) => boolean,
): Promise<SwiftHookEvent[]> {
  const caller = await appCaller(SWIFT_APIS, callerName);
  return eventsOf(declaration, caller, (events) => events.some(recorded));
}

// The event of the app's call of an API of Apple's frameworks, which `isCall` tells from the system's calls
async function apiEvent(
  declaration: SwiftHookDeclaration,
  callerName: string,
  isCall: (event: SwiftHookEvent) => boolean,
): Promise<SwiftHookEvent | undefined> {
  return (await eventsOfApi(declaration, callerName, isCall)).find(isCall);
}

const firstArg = (event: SwiftHookEvent) => event.argsIn?.[0]?.value;

// [argument values, return value] of each event
const valuesOf = (events: SwiftHookEvent[]) => events.map((event) => [(event.argsIn ?? []).map((arg) => arg.value), event.returnValue?.value]);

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
    // CryptoKit is built for library evolution: its structs that aren't @frozen are passed by address
    it("hooks CryptoKit.SymmetricKey.init(size:) of Apple's CryptoKit: its struct by address, the key returned at x8", async () => {
      const { hooks, warnings } = await resolve(swiftHook("struct", "CryptoKit.SymmetricKey", "init(size:)"));

      expect(hooks!.map((hook) => [describeSwiftHook(hook), hook.argLocations, hook.returnLocation, hook.returns?.type])).toEqual([
        ["CryptoKit.SymmetricKey.init(size:)", [address(0)], { kind: "returnBuffer" }, "CryptoKit.SymmetricKey"],
      ]);
      expect(warnings).toEqual([]);
    });

    // the demangled names of Apple's methods have ownership (`__shared`) and generic types (`Swift.Optional<...>`)
    it("hooks Foundation.URL.init(string:), its Optional of a URL returned at x8", async () => {
      const { hooks, warnings } = await resolve(swiftHook("struct", "Foundation.URL", "init(string:)"));

      expect(hooks!.map((hook) => [describeSwiftHook(hook), hook.returns?.type, hook.returnLocation])).toEqual([
        ["Foundation.URL.init(string:)", "Swift.Optional<Foundation.URL>", { kind: "returnBuffer" }],
      ]);
      expect(hooks![0].params.map((param) => [param.type, param.name])).toEqual([["Swift.String", "string"]]);
      expect(warnings).toEqual([]);
    });

    it("hooks init() and finalize() of the nested struct CryptoKit.Insecure.MD5, their structs returned at x8", async () => {
      const init = await resolve(swiftHook("struct", "Insecure.MD5", "init()"));
      const finalize = await resolve(swiftHook("struct", "Insecure.MD5", "finalize"));

      expect(
        [...(init.hooks ?? []), ...(finalize.hooks ?? [])].map((hook) => [describeSwiftHook(hook), hook.returns?.type, hook.returnLocation]),
      ).toEqual([
        ["CryptoKit.Insecure.MD5.init()", "CryptoKit.Insecure.MD5", { kind: "returnBuffer" }],
        ["CryptoKit.Insecure.MD5.finalize()", "CryptoKit.Insecure.MD5Digest", { kind: "returnBuffer" }],
      ]);
    });

    it("hooks Foundation.Data.write(to:options:): the URL by address, the option set imported from C in x1", async () => {
      const { hooks } = await resolve(swiftHook("struct", "Foundation.Data", "write(to:options:)"));

      expect(hooks!.map((hook) => [describeSwiftHook(hook), hook.argLocations, hook.throws])).toEqual([
        ["Foundation.Data.write(to:options:)", [address(0), int(8, 1)], true],
      ]);
    });

    it("hooks Foundation.Date.init(timeIntervalSinceNow:), its Double in d0, the Date, which isn't @frozen, returned at x8", async () => {
      const { hooks } = await resolve(swiftHook("struct", "Foundation.Date", "init(timeIntervalSinceNow:)"));

      expect(hooks!.map((hook) => [describeSwiftHook(hook), hook.argLocations, hook.returnLocation])).toEqual([
        ["Foundation.Date.init(timeIntervalSinceNow:)", [d(0)], { kind: "returnBuffer" }],
      ]);
    });

    it("hooks a method with an array, a reference to its storage", async () => {
      const { hooks } = await resolve(swiftHook("struct", "MastgTest", "passList"));

      expect(hooks!.map((hook) => [hook.params[0].type, hook.argLocations, hook.returnLocation])).toEqual([
        ["Swift.Array<Swift.String>", [int(8, 0)], int(8, 0)],
      ]);
    });

    it("hooks a method with an Objective-C class, passed as a reference", async () => {
      const { hooks } = await resolve(swiftHook("struct", "MastgTest", "passDecimalNumber"));

      expect(hooks!.map((hook) => [hook.params[0].type, hook.argLocations, hook.returns?.type])).toEqual([
        ["__C.NSDecimalNumber", [int(8, 0)], "__C.NSDecimalNumber"],
      ]);
    });

    it("hooks a method with an enum without payload, its case's index in one byte", async () => {
      const { hooks } = await resolve(swiftHook("struct", "MastgTest", "passEnum"));

      expect(hooks!.map((hook) => [hook.params[0].type, hook.argLocations, hook.returnLocation])).toEqual([
        [`${STRUCT}.Direction`, [int(1, 0)], int(1, 0)],
      ]);
    });

    it("skips a method with an argument of a type it doesn't know the layout of, e.g. a generic parameter", async () => {
      const { hooks, warnings } = await resolve(swiftHook("enum", CATALOG, "passGeneric"));

      expect(hooks).toBeNull();
      expect(warnings.join("\n")).toMatch("frooky doesn't know where a 'A' argument is passed yet");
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

    it("waits for a type that isn't loaded, and warns that it does", async () => {
      const manager = new SwiftHookManager(stackTrace, {} as FrookyAgent);
      const warnSpy = spyOn(logger, "warn");

      const [resolution] = await manager.resolveHooks([swiftHook("class", "FrookyTypeThatIsNeverLoaded", "anything")]);
      const messages = warnSpy.mock.calls.map(([message]) => String(message));
      warnSpy.mockRestore();

      expect(isWaiting(await resolution)).toBeTruthy();
      expect(messages).toEqual([
        "No loaded Swift class matches 'FrookyTypeThatIsNeverLoaded': its hooks wait until a module that has it loads. Check its name if the app has loaded it already.",
      ]);
    });

    // A method the type doesn't have: the declaration resolves to null once its type is found, and the warning says
    // which type was found. The framework's methods are no concern of these tests.
    const MISSING_METHOD = "frookyMethodThatDoesNotExist";

    it("resolves a type once the module that has it loads", async () => {
      const framework = unloadedSwiftFramework();
      const manager = new SwiftHookManager(stackTrace, {} as FrookyAgent);
      const warnSpy = spyOn(logger, "warn");
      let messages: string[];
      try {
        const [resolution] = await manager.resolveHooks([swiftHook(framework.swiftKind, framework.swiftType, MISSING_METHOD)]);
        const result = await resolution;
        if (!isWaiting(result)) throw new Error(`expected the hook to wait for ${framework.swiftType}`);
        framework.load();

        expect(await within(result.waiting, 5000, `Waiting for ${framework.swiftType}`)).toBeNull();
      } finally {
        messages = warnSpy.mock.calls.map(([message]) => String(message));
        warnSpy.mockRestore();
      }
      expect(messages[messages.length - 1]).toContain(
        `No hookable method of Swift ${framework.swiftKind} '${framework.swiftType}' matches ${MISSING_METHOD}`,
      );
    });

    it("finds the types of a module that loaded after the types were indexed, with no hook waiting for it", async () => {
      expect((await resolve(swiftHook("struct", "MastgTest", "passInt32"))).hooks).not.toBeNull();
      const framework = unloadedSwiftFramework();
      framework.load();

      const { hooks, warnings } = await resolve(swiftHook(framework.swiftKind, framework.swiftType, MISSING_METHOD));

      expect(hooks).toBeNull();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(`No hookable method of Swift ${framework.swiftKind} '${framework.swiftType}' matches ${MISSING_METHOD}`);
    });
  });

  // each test hooks another method: attaching to a method again after a detach can take a long time to be committed
  describe("typeNameSuffixes()", () => {
    it("lists the qualified name and each shorter one down to the type's own name", () => {
      expect(typeNameSuffixes("CryptoKit.Insecure.MD5")).toEqual(["CryptoKit.Insecure.MD5", "Insecure.MD5", "MD5"]);
      expect(typeNameSuffixes("MyApp.LoginViewModel")).toEqual(["MyApp.LoginViewModel", "LoginViewModel"]);
    });
  });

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

    it("decodes a Double and a Float, from the floating-point registers", async () => {
      const double = await eventsOf(swiftHook("struct", "MastgTest", "passDouble"), (address) =>
        new NativeFunction(address, "double", ["double"])(3.25),
      );
      const float = await eventsOf(swiftHook("struct", "MastgTest", "passFloat"), (address) => new NativeFunction(address, "float", ["float"])(2.5));

      expect([double[0].argsIn, double[0].returnValue]).toEqual([[{ type: "Swift.Double", value: 3.25 }], { type: "Swift.Double", value: 3.25 }]);
      expect([float[0].argsIn, float[0].returnValue]).toEqual([[{ type: "Swift.Float", value: 2.5 }], { type: "Swift.Float", value: 2.5 }]);
    });

    it(
      "decodes the Double of Foundation.Date.init(timeIntervalSinceNow:), an API of Apple's Foundation, and the Date it returns at x8",
      async () => {
        // the app's call, which gives the Date a buffer at x8; the system calls it too, with other values
        const call = await apiEvent(
          swiftHook("struct", "Foundation.Date", "init(timeIntervalSinceNow:)"),
          "callDate",
          (e) => e.argsIn?.[0]?.value === 60,
        );

        expect(call?.argsIn).toEqual([{ type: "Swift.Double", name: "timeIntervalSinceNow", value: 60 }]);
        // a minute after the call, as ISO 8601
        expect(call?.returnValue?.type).toBe("Foundation.Date");
        const secondsAhead = (Date.parse(String(call?.returnValue?.value)) - Date.now()) / 1000;
        expect(secondsAhead > 30 && secondsAhead <= 60).toBe(true);
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it("decodes an Optional of a class instance as its reference, nil as null", async () => {
      const events = await eventsOf(swiftHook("enum", "MastgAbiCatalog", "passOptionalBox"), (address) =>
        new NativeFunction(address, "pointer", ["pointer"])(NULL),
      );

      expect([events[0].argsIn, events[0].returnValue]).toEqual([
        [{ type: "Swift.Optional<MASTestApp.MastgBox>", value: null }],
        { type: "Swift.Optional<MASTestApp.MastgBox>", value: null },
      ]);
    });

    it("decodes a struct split into a d and an x register as an object of its fields", async () => {
      const events = await eventsOfCallers(swiftHook("enum", SWIFT_APIS, "passMixed"), ["callPassMixed"], SWIFT_APIS);

      expect(valuesOf(events)).toEqual([[[{ ratio: 0.5, count: "8" }], { ratio: 0.5, count: "8" }]]);
      expect(events[0].argsIn![0].type).toBe(`${TARGET_APP}.MastgMixed`);
    });

    it("decodes a struct of two Int32, merged into one x register", async () => {
      const events = await eventsOfCallers(swiftHook("enum", CATALOG, "passPair32"), ["callPair32"]);

      expect(valuesOf(events)).toEqual([[[{ a: -3, b: 7 }], { a: -3, b: 7 }]]);
    });

    it("decodes a struct of a Bool and an Int8, merged into one x register, and a Float in an s register", async () => {
      const events = await eventsOfCallers(swiftHook("enum", CATALOG, "passFlags"), ["callFlags"]);

      expect(valuesOf(events)).toEqual([[[{ on: true, level: -2, ratio: 2.5 }], { on: true, level: -2, ratio: 2.5 }]]);
    });

    it("decodes a struct in a struct", async () => {
      const value = { mixed: { ratio: 1.5, count: CATALOG_INT_1 }, name: "frooky" };

      const events = await eventsOfCallers(swiftHook("enum", CATALOG, "passLabeled"), ["callLabeled"]);

      expect(valuesOf(events)).toEqual([[[value], value]]);
    });

    it("decodes a struct of more than 4 parts, passed by address and returned at the address x8 held", async () => {
      const value = Object.fromEntries(["a", "b", "c", "d", "e"].map((field, i) => [field, CATALOG_INTS[i]]));

      const events = await eventsOfCallers(swiftHook("enum", CATALOG, "passFiveInts"), ["callFiveInts"]);

      expect(valuesOf(events)).toEqual([[[value], value]]);
    });

    it("decodes a tuple as an array", async () => {
      const events = await eventsOfCallers(swiftHook("enum", CATALOG, "passTuple"), ["callTuple"]);

      expect(valuesOf(events)).toEqual([[[[CATALOG_INT_1, 1.5]], [CATALOG_INT_1, 1.5]]]);
    });

    it("decodes Optionals of numbers with a tag after the value, as their value or null", async () => {
      const int = await eventsOfCallers(swiftHook("enum", CATALOG, "passOptionalInt"), ["callOptionalInt", "callOptionalIntNone"]);
      const int32 = await eventsOfCallers(swiftHook("enum", CATALOG, "passOptionalInt32"), ["callOptionalInt32", "callOptionalInt32None"]);
      const double = await eventsOfCallers(swiftHook("enum", CATALOG, "passOptionalDouble"), ["callOptionalDouble", "callOptionalDoubleNone"]);

      expect([valuesOf(int), valuesOf(int32), valuesOf(double)]).toEqual([
        [
          [[CATALOG_INT_1], CATALOG_INT_1],
          [[null], null],
        ],
        [
          [[-3], -3],
          [[null], null],
        ],
        [
          [[1.5], 1.5],
          [[null], null],
        ],
      ]);
    });

    it("decodes Optionals whose nil is a bit pattern the value doesn't use: of a String, Data, an enum", async () => {
      const string = await eventsOfCallers(swiftHook("enum", CATALOG, "passOptionalString"), ["callOptionalString", "callOptionalStringNone"]);
      const data = await eventsOfCallers(swiftHook("enum", CATALOG, "passOptionalData"), ["callOptionalData", "callOptionalDataNone"]);
      const color = await eventsOfCallers(swiftHook("enum", CATALOG, "passOptionalColor"), ["callOptionalColor", "callOptionalColorNone"]);

      expect([valuesOf(string), valuesOf(data), valuesOf(color)]).toEqual([
        [
          [["frooky"], "frooky"],
          [[null], null],
        ],
        [
          [["0x66726f6f6b79"], "0x66726f6f6b79"],
          [[null], null],
        ],
        [
          [["blue"], "blue"],
          [[null], null],
        ],
      ]);
    });

    it("decodes an Optional of a struct, with a tag after the struct", async () => {
      const value = { ratio: 1.5, count: CATALOG_INT_1 };

      const events = await eventsOfCallers(swiftHook("enum", CATALOG, "passOptionalMixed"), ["callOptionalMixed", "callOptionalMixedNone"]);

      expect(valuesOf(events)).toEqual([
        [[value], value],
        [[null], null],
      ]);
    });

    it("decodes an enum as the name of its case, with its payload", async () => {
      const color = await eventsOfCallers(swiftHook("enum", CATALOG, "passColor"), ["callColor"]);
      const payload = await eventsOfCallers(swiftHook("enum", CATALOG, "passPayload"), ["callPayloadRatio", "callPayloadPair"]);

      expect([valuesOf(color), valuesOf(payload)]).toEqual([
        [[["blue"], "blue"]],
        [
          [[{ ratio: 1.5 }], { ratio: 1.5 }],
          [[{ pair: CATALOG_INTS.slice(0, 2) }], { pair: CATALOG_INTS.slice(0, 2) }],
        ],
      ]);
    });

    it("decodes an Array element by element", async () => {
      const strings = await eventsOfCallers(swiftHook("enum", CATALOG, "passStringArray"), ["callStringArray"]);
      const ints = await eventsOfCallers(swiftHook("enum", CATALOG, "passArray"), ["callArray"]);

      expect([valuesOf(strings), valuesOf(ints)]).toEqual([
        [[[["a", "frooky"]], ["a", "frooky"]]],
        [[[CATALOG_INTS.slice(0, 2)], CATALOG_INTS.slice(0, 2)]],
      ]);
    });

    it("decodes Foundation's Data as hex, a Date as ISO 8601 and a URL, passed by address, as its absolute string", async () => {
      const data = await eventsOfCallers(swiftHook("enum", CATALOG, "passData"), ["callData"]);
      const date = await eventsOfCallers(swiftHook("enum", CATALOG, "passDate"), ["callPassDate"]);
      const url = await eventsOfCallers(swiftHook("enum", CATALOG, "passURL"), ["callPassURL"]);

      expect([valuesOf(data), valuesOf(date), valuesOf(url)]).toEqual([
        [[["0x66726f6f6b79"], "0x66726f6f6b79"]],
        [[["2001-01-01T00:00:01.500Z"], "2001-01-01T00:00:01.500Z"]],
        [[["https://mas.owasp.org/MASTG/"], "https://mas.owasp.org/MASTG/"]],
      ]);
    });

    it("decodes an inout argument on entry and on leave", async () => {
      const events = await eventsOfCallers(swiftHook("enum", CATALOG, "passInoutIncrement"), ["callInoutIncrement"]);

      expect([events[0].argsIn, events[0].argsOut]).toEqual([
        [{ type: "Swift.Int", value: CATALOG_INT_1 }],
        [{ type: "Swift.Int", value: CATALOG_INTS[1] }],
      ]);
    });

    it(
      "decodes the Optional<URL> Foundation.URL.init(string:) returns at x8",
      async () => {
        const events = await eventsOfApi(
          swiftHook("struct", "Foundation.URL", "init(string:)"),
          "callURL",
          (event) => event.argsIn![0].value === "https://mas.owasp.org/?token=abc",
        );

        // the system calls it too, with other values
        expect(events.map((event) => [event.argsIn![0].value, event.returnValue?.value])).toContainEqual([
          "https://mas.owasp.org/?token=abc",
          "https://mas.owasp.org/?token=abc",
        ]);
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "decodes the URL and the options of Foundation.Data.write(to:options:)",
      async () => {
        const isWrite = (event: SwiftHookEvent) => String(event.argsIn![0].value).endsWith("/frooky-swift.txt");
        const events = await eventsOfApi(swiftHook("struct", "Foundation.Data", "write(to:options:)"), "callDataWrite", isWrite);

        const written = events.find(isWrite);
        expect(written?.argsIn!.map((arg) => [arg.name, arg.type])).toEqual([
          ["to", "Foundation.URL"],
          ["options", "__C.NSDataWritingOptions"],
        ]);
        expect([String(written?.argsIn![0].value).startsWith("file:///"), written?.argsIn![1].value]).toEqual([true, "0"]);
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "decodes the parts of an API request: URLComponents, URLQueryItem, URLRequest and the header set on it",
      async () => {
        const components = await apiEvent(
          swiftHook("struct", "Foundation.URLComponents", "init(string:)"),
          "callURLRequest",
          (event) => firstArg(event) === "https://mas.owasp.org/api",
        );
        const item = await apiEvent(
          swiftHook("struct", "Foundation.URLQueryItem", "init(name:value:)"),
          "callURLRequest",
          (event) => firstArg(event) === "api_key",
        );
        const request = await apiEvent(
          swiftHook("struct", "Foundation.URLRequest", "init(url:cachePolicy:timeoutInterval:)"),
          "callURLRequest",
          (event) => String(firstArg(event)).startsWith("https://mas.owasp.org/api?"),
        );
        const header = await apiEvent(swiftHook("struct", "Foundation.URLRequest", "setValue(_:forHTTPHeaderField:)"), "callURLRequest", (event) =>
          String(firstArg(event)).startsWith("Bearer "),
        );

        // the structs returned at x8, decoded as the Objective-C objects they bridge to
        expect([components?.argsIn, components?.returnValue?.type]).toEqual([
          [{ type: "Swift.String", name: "string", value: "https://mas.owasp.org/api" }],
          "Swift.Optional<Foundation.URLComponents>",
        ]);
        expect(String(components?.returnValue?.value)).toMatch(/mas\.owasp\.org/);
        expect(item?.argsIn?.map((arg) => arg.value)).toEqual(["api_key", "s3cr3t"]);
        expect(String(item?.returnValue?.value)).toMatch(/s3cr3t/);
        // the URL by address, the cache policy imported from C in an x register, the timeout in d0
        expect(request?.argsIn?.map((arg) => [arg.name, arg.value])).toEqual([
          ["url", "https://mas.owasp.org/api?api_key=s3cr3t"],
          ["cachePolicy", "1"],
          ["timeoutInterval", 30],
        ]);
        expect(String(request?.returnValue?.value)).toMatch(/api_key=s3cr3t/);
        // a mutating method, self by address in x20; it returns nothing
        expect(valuesOf(header ? [header] : [])).toEqual([[["Bearer frooky-token", "Authorization"], undefined]]);
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "decodes the path Foundation.URL.appendingPathComponent(_:) gets and the URL it returns at x8",
      async () => {
        const event = await apiEvent(
          swiftHook("struct", "Foundation.URL", "appendingPathComponent(_:)"),
          "callAppendPath",
          (e) => firstArg(e) === "frooky-secret.key",
        );

        expect(String(event?.returnValue?.value)).toMatch(/^file:\/\/\/.*\/frooky-secret\.key$/);
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "decodes the file Foundation.Data.init(contentsOf:options:) reads and its contents as hex",
      async () => {
        const event = await apiEvent(swiftHook("struct", "Foundation.Data", "init(contentsOf:options:)"), "callReadFile", (e) =>
          String(firstArg(e)).endsWith("/frooky-read.txt"),
        );

        expect([event?.argsIn?.[1]?.value, event?.returnValue]).toEqual(["0", { type: "Foundation.Data", value: "0x66726f6f6b792066696c65" }]);
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "decodes the bytes Foundation.Data.init(base64Encoded:options:) decodes",
      async () => {
        const event = await apiEvent(
          swiftHook("struct", "Foundation.Data", "init(base64Encoded:options:)"),
          "callBase64",
          (e) => firstArg(e) === "ZnJvb2t5",
        );

        expect(event?.returnValue).toEqual({ type: "Swift.Optional<Foundation.Data>", value: "0x66726f6f6b79" });
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "decodes the string Foundation.UUID.init(uuidString:) parses and the UUID it returns",
      async () => {
        const uuid = "E621E1F8-C36C-495A-93FC-0C247A3E6E5F";
        const event = await apiEvent(swiftHook("struct", "Foundation.UUID", "init(uuidString:)"), "callUUID", (e) => firstArg(e) === uuid);

        // the NSUUID it bridges to, or its 16 bytes if frooky knows its layout
        expect(event?.returnValue?.type).toBe("Swift.Optional<Foundation.UUID>");
        expect(JSON.stringify(event?.returnValue?.value)).toMatch(new RegExp(`${uuid}|230,33,225,248`, "i"));
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "decodes the plaintext CryptoKit's AES.GCM.open(_:using:) returns, its sealed box and key by address",
      async () => {
        const event = await apiEvent(
          swiftHook("enum", "CryptoKit.AES.GCM", "open(_:using:)"),
          "callAESGCMOpen",
          (e) => e.returnValue?.value === "0x66726f6f6b7920736563726574",
        );

        // their layouts are private to CryptoKit and they bridge to nothing: objects of their fields as they are in this
        // version of CryptoKit
        expect(event?.argsIn?.map((arg) => [arg.type, arg.name, typeof arg.value])).toEqual([
          ["CryptoKit.AES.GCM.SealedBox", undefined, "object"],
          ["CryptoKit.SymmetricKey", "using", "object"],
        ]);
        expect(event?.returnValue?.type).toBe("Foundation.Data");
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "decodes Foundation.Data and Optional<Foundation.Data> as UTF-8 text with decoder: string",
      async () => {
        const openEvent = await apiEvent(
          swiftHook("enum", "CryptoKit.AES.GCM", "open(_:using:)", { returns: { ...DEFAULT_DECODER_SETTINGS, decoder: "string" } }),
          "callAESGCMOpen",
          (e) => e.returnValue?.value === "frooky secret",
        );
        expect(openEvent?.returnValue).toEqual({ type: "Foundation.Data", value: "frooky secret" });

        const base64Event = await apiEvent(
          swiftHook("struct", "Foundation.Data", "init(base64Encoded:options:)", {
            returns: { ...DEFAULT_DECODER_SETTINGS, decoder: "string" },
          }),
          "callBase64",
          (e) => firstArg(e) === "ZnJvb2t5",
        );
        expect(base64Event?.returnValue).toEqual({ type: "Swift.Optional<Foundation.Data>", value: "frooky" });
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "decodes Foundation.Calendar.date(byAdding:value:to:wrappingComponents:), whose types frooky knows from their metadata alone",
      async () => {
        const event = await apiEvent(
          swiftHook("struct", "Foundation.Calendar", "date(byAdding:value:to:wrappingComponents:)"),
          "callCalendarAdd",
          (e) => e.argsIn?.[1]?.value === "7" && e.argsIn?.[2]?.value === "2001-01-01T00:00:00.000Z",
        );

        // Calendar.Component and Date aren't @frozen: by address in x0 and x2, the Component's case named by its
        // metadata; the Int in x1, the Bool in x3
        expect(event?.argsIn?.map((arg) => [arg.type, arg.name, arg.value])).toEqual([
          ["Foundation.Calendar.Component", "byAdding", "day"],
          ["Swift.Int", "value", "7"],
          ["Foundation.Date", "to", "2001-01-01T00:00:00.000Z"],
          ["Swift.Bool", "wrappingComponents", false],
        ]);
        // an Optional of a Date, which uses all its bit patterns: the Date and a tag byte, at x8
        expect(event?.returnValue).toEqual({ type: "Swift.Optional<Foundation.Date>", value: "2001-01-08T00:00:00.000Z" });
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "decodes the Range<Int>, a @frozen struct of the standard library, Foundation.Calendar.range(of:in:for:) returns",
      async () => {
        const event = await apiEvent(
          swiftHook("struct", "Foundation.Calendar", "range(of:in:for:)"),
          "callCalendarRange",
          (e) => e.argsIn?.[2]?.value === "2001-01-01T00:00:00.000Z",
        );

        expect(event?.argsIn?.map((arg) => [arg.name, arg.value])).toEqual([
          ["of", "day"],
          ["in", "month"],
          ["for", "2001-01-01T00:00:00.000Z"],
        ]);
        // the days of January: the Range's two Ints and the Optional's tag in x0 to x2
        expect(event?.returnValue).toEqual({ type: "Swift.Optional<Swift.Range<Swift.Int>>", value: { lowerBound: "1", upperBound: "32" } });
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "decodes Foundation.TimeZone.init(identifier:), its Optional<TimeZone> returned at x8 as the NSTimeZone it bridges to",
      async () => {
        const event = await apiEvent(
          swiftHook("struct", "Foundation.TimeZone", "init(identifier:)"),
          "callTimeZone",
          (e) => firstArg(e) === "Europe/Zurich",
        );

        expect(event?.returnValue?.type).toBe("Swift.Optional<Foundation.TimeZone>");
        expect(String(event?.returnValue?.value)).toMatch(/Europe\/Zurich/);
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "decodes the String Foundation.Data.base64EncodedString(options:) returns, its options imported from C",
      async () => {
        const event = await apiEvent(
          swiftHook("struct", "Foundation.Data", "base64EncodedString(options:)"),
          "callBase64Encode",
          (e) => e.returnValue?.value === "ZnJvb2t5IGtleQ==",
        );

        expect([event?.argsIn, event?.returnValue]).toEqual([
          [{ type: "__C.NSDataBase64EncodingOptions", name: "options", value: "0" }],
          { type: "Swift.String", value: "ZnJvb2t5IGtleQ==" },
        ]);
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it("records the hashCode of an instance method's self, in x20", async () => {
      const [callBoxEcho] = (await resolve(swiftHook("enum", CATALOG, "callBoxEcho"))).hooks!;
      const call = new NativeFunction(callBoxEcho.address, "int64", []);

      // final: found by its mangled symbol only
      const events = await eventsOf(swiftHook("class", "MastgBox", "$s10MASTestApp8MastgBoxC4echoyS2iF"), () => call());

      expect([events[0].argsIn, events[0].returnValue]).toEqual([
        [{ type: "Swift.Int", value: CATALOG_INT_1 }],
        { type: "Swift.Int", value: CATALOG_INT_1 },
      ]);
      expect(typeof events[0].hashCode).toBe("string");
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

  describe("caller filters", () => {
    // The events of `method` of `type` with a callerFilter on the module of the app's caller `callerName`, and the debug
    // messages logged meanwhile
    async function filteredEventsOfCaller(type: string, method: string, callerName: string): Promise<{ events: SwiftHookEvent[]; debug: string[] }> {
      const [caller] = (await resolve(swiftHook("enum", type, callerName))).hooks!;
      const hookSettings = { ...DEFAULT_HOOK_SETTINGS, callerFilter: [exactName(Process.getModuleByAddress(caller.address).name)] };
      const debugSpy = spyOn(logger, "debug");
      try {
        const events = await eventsOfCallers(swiftHook("enum", type, method, { hookSettings }), [callerName], type);
        return { events, debug: debugSpy.mock.calls.map(([message]) => String(message)) };
      } finally {
        debugSpy.mockRestore();
      }
    }

    it("checks the callerFilter in native code, with a struct in a d and an x register of a call from its module", async () => {
      const { events, debug } = await filteredEventsOfCaller(SWIFT_APIS, "passMixed", "callPassMixed");

      expect(debug).toContain(`Caller filter on ${SWIFT_APIS}.passMixed(_:): checked in native code`);
      expect(valuesOf(events)).toEqual([[[{ ratio: 0.5, count: "8" }], { ratio: 0.5, count: "8" }]]);
    });

    it("checks the callerFilter in native code, with a struct passed by address and returned at the address x8 held", async () => {
      const value = Object.fromEntries(["a", "b", "c", "d", "e"].map((field, i) => [field, CATALOG_INTS[i]]));

      const { events, debug } = await filteredEventsOfCaller(CATALOG, "passFiveInts", "callFiveInts");

      expect(debug).toContain(`Caller filter on ${CATALOG}.passFiveInts(_:): checked in native code`);
      expect(valuesOf(events)).toEqual([[[value], value]]);
    });
  });
});
