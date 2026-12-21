import Swift from "frida-swift-bridge";
import { AgentContext } from "../../../shared/hook/agentContext";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../../../shared/defaultValues";
import { SwiftHookDeclaration, SwiftTypeKind } from "../../../shared/hook/hookDeclaration";
import { isWaiting, Resolution } from "../../../shared/hook/hookManager";
import { normalizeInputSwiftParams } from "../../../shared/inputParsing/inputSwiftHookCollection";
import { CallerFilter } from "../../../shared/frookySettings";
import { filteredCallCount } from "../../../shared/hook/hook";
import { logger } from "../../../shared/logger";
import { PlatformStackTrace } from "../../../shared/platformStackTrace";
import { canCompileCModule, HANG_TIMEOUT_MS, untilHooked } from "../../../shared/testSupport";
import { sleepMilliseconds } from "../../../shared/utils";
import { IosStackTrace } from "../../iosStackTrace";
import { unloadedSwiftFramework, within } from "../../testModules";
import { decodeSwiftValue } from "../decoders/swiftDecoders";
import { attachToPlainFunction } from "../swiftBridgeWorkarounds";
import { typeNameSuffixes } from "../swiftRuntimeTypes";
import { describeSwiftHook, SwiftHook } from "./swiftHook";
import { SwiftHookEvent } from "./swiftHookEvent";
import { SwiftHookManager } from "./swiftHookManager";

// Swift types in the iOS target app (tests/target-apps/ios/value-passing).
const TARGET_APP = "MASTestApp";
const SERVICE = `${TARGET_APP}.MastgSwiftService`;
const STRUCT = `${TARGET_APP}.MastgTest`;
const ENUM = `${TARGET_APP}.MastgDirection`;
const CHECKSUM = `${TARGET_APP}.MastgCrypto.Legacy.Checksum`;
const CATALOG = `${TARGET_APP}.MastgAbiCatalog`;
// int(1) to int(9) of MastgAbiCatalog: 0x0A0A0A0A0A0A0A01 to ...09.
const CATALOG_INT_1 = "723401728380766721";
const CATALOG_INTS = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((k) => (723401728380766720n + BigInt(k)).toString());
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

async function resolve(declaration: SwiftHookDeclaration): Promise<{ hooks: SwiftHook[] | null; warnings: string[] }> {
  const manager = new SwiftHookManager(stackTrace, {} as AgentContext);
  const warnSpy = spyOn(logger, "warn");
  try {
    const [hooks] = await resultsOf(await manager.resolveHooks([declaration]));
    return { hooks, warnings: warnSpy.mock.calls.map(([message]) => String(message)) };
  } finally {
    warnSpy.mockRestore();
  }
}

const targetsOf = (hooks: SwiftHook[] | null) => (hooks ?? []).map(describeSwiftHook).sort();

function smallString(text: string): [UInt64, UInt64] {
  let first = 0n;
  let second = (0xen << 60n) | (BigInt(text.length) << 56n);
  for (let i = 0; i < text.length; i++) {
    const byte = BigInt(text.charCodeAt(i));
    if (i < 8) first |= byte << BigInt(i * 8);
    else second |= byte << BigInt((i - 8) * 8);
  }
  return [uint64(first.toString()), uint64(second.toString())];
}

async function eventsOf(
  declaration: SwiftHookDeclaration,
  call: (address: NativePointer) => void,
  recorded: (events: SwiftHookEvent[]) => boolean = (events) => events.length > 0,
): Promise<SwiftHookEvent[]> {
  const events: SwiftHookEvent[] = [];
  const agent = { addEventToLog: (event: SwiftHookEvent) => events.push(event) } as unknown as AgentContext;
  const manager = new SwiftHookManager(stackTrace, agent);
  const warnSpy = spyOn(logger, "warn");
  let hooks: SwiftHook[] | null;
  let registered = 0;
  let warnings: string[];
  try {
    [hooks] = await resultsOf(await manager.resolveHooks([declaration]));
    if (hooks?.length) registered = manager.registerHooks(hooks);
  } finally {
    warnings = warnSpy.mock.calls.map(([message]) => String(message));
    warnSpy.mockRestore();
  }
  if (!hooks?.length) {
    throw new Error(`${declaration.swiftType} ${declaration.method} resolved to no hook: ${JSON.stringify(warnings)}`);
  }
  if (registered !== hooks.length) {
    throw new Error(`${declaration.swiftType} ${declaration.method} registered ${registered}/${hooks.length}: ${JSON.stringify(warnings)}`);
  }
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

async function appCaller(kind: SwiftTypeKind, type: string, name: string): Promise<() => void> {
  const [caller] = (await resolve(swiftHook(kind, type, name))).hooks!;
  const call = new NativeFunction(caller.address, "int64", []);
  return () => call();
}

async function eventsOfCallers(
  declaration: SwiftHookDeclaration,
  callerNames: string[],
  callerType = CATALOG,
  callerKind: SwiftTypeKind = "enum",
): Promise<SwiftHookEvent[]> {
  const callers: (() => void)[] = [];
  for (const name of callerNames) callers.push(await appCaller(callerKind, callerType, name));
  const events = await eventsOf(
    declaration,
    () => callers.forEach((call) => call()),
    (events) => events.length >= callerNames.length,
  );
  return events.slice(-callerNames.length);
}

async function eventsOfApi(
  declaration: SwiftHookDeclaration,
  callerName: string,
  recorded: (event: SwiftHookEvent) => boolean,
): Promise<SwiftHookEvent[]> {
  const caller = await appCaller("enum", SWIFT_APIS, callerName);
  return eventsOf(declaration, caller, (events) => events.some(recorded));
}

async function apiEvent(
  declaration: SwiftHookDeclaration,
  callerName: string,
  isCall: (event: SwiftHookEvent) => boolean,
): Promise<SwiftHookEvent | undefined> {
  return (await eventsOfApi(declaration, callerName, isCall)).find(isCall);
}

const firstArg = (event: SwiftHookEvent) => event.argsIn?.[0]?.value;

const valuesOf = (events: SwiftHookEvent[]) => events.map((event) => [(event.argsIn ?? []).map((arg) => arg.value), event.returnValue?.value]);

const RECORD_TEST_TIMEOUT_MS = HANG_TIMEOUT_MS + 10_000;

function describeEvent(event: SwiftHookEvent): string {
  const args = (event.argsIn ?? []).map((arg) => `${arg.name ? `${arg.name}=` : ""}${JSON.stringify(arg.value)}`).join(", ");
  const stack = event.stackTrace?.nativeStackTrace.length ? " with a native stack trace" : "";
  return `${args} -> ${JSON.stringify(event.returnValue?.value)}${stack}`;
}

async function recordCalls(
  declarations: SwiftHookDeclaration[],
  methodName: string,
  call: (address: NativePointer) => void,
): Promise<{ hooks: number; events: string[]; logged: string[] }> {
  const events: SwiftHookEvent[] = [];
  const agent = { addEventToLog: (event: SwiftHookEvent) => events.push(event) } as unknown as AgentContext;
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
    it("resolves every overload of a class's method by its name", async () => {
      const { hooks } = await resolve(swiftHook("class", "MastgSwiftService", "greet"));

      expect(targetsOf(hooks)).toEqual([`${SERVICE}.greet(_:)`, `${SERVICE}.greet(_:times:)`]);
      for (const hook of hooks!) {
        expect([hook.swiftType, hook.swiftKind, hook.methodName, hook.methodType]).toEqual([SERVICE, "class", "greet", "instance"]);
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
      const manager = new SwiftHookManager(stackTrace, {} as AgentContext);

      const [version, authenticate] = await resultsOf(
        await manager.resolveHooks([swiftHook("class", SERVICE, "version"), swiftHook("class", SERVICE, "authenticate(user:password:)")]),
      );

      expect(version!.map((hook) => [describeSwiftHook(hook), hook.methodType, hook.params.length, hook.returns?.type])).toEqual([
        [`${SERVICE}.version()`, "static", 0, "Swift.Int"],
      ]);
      expect(authenticate![0].params.map((param) => [param.type, param.name])).toEqual([
        ["Swift.String", "user"],
        ["Swift.String", "password"],
      ]);
      expect(authenticate![0].returns?.type).toBe("Swift.Bool");
    });

    it("finds the static methods of a struct by their symbols", async () => {
      const { hooks } = await resolve(swiftHook("struct", "MastgTest", "passInt32"));

      expect(hooks!.map((hook) => [describeSwiftHook(hook), hook.swiftKind, hook.methodType, hook.returns?.type])).toEqual([
        [`${STRUCT}.passInt32(_:)`, "struct", "static", "Swift.Int32"],
      ]);
      expect(hooks![0].params.map((param) => param.type)).toEqual(["Swift.Int32"]);
      expect(String(hooks![0].mangledSymbol)).toMatch(/^\$s10MASTestApp9MastgTestV9passInt32/);
    });

    it("finds the static and instance methods of an enum", async () => {
      const manager = new SwiftHookManager(stackTrace, {} as AgentContext);

      const [named, turnedRight] = await resultsOf(
        await manager.resolveHooks([swiftHook("enum", "MastgDirection", "named(_:)"), swiftHook("enum", "MastgDirection", "turnedRight()")]),
      );

      expect(named!.map((hook) => [describeSwiftHook(hook), hook.methodType, hook.returns?.type])).toEqual([[`${ENUM}.named(_:)`, "static", ENUM]]);
      expect(turnedRight!.map((hook) => [describeSwiftHook(hook), hook.methodType, hook.params.length])).toEqual([
        [`${ENUM}.turnedRight()`, "instance", 0],
      ]);
    });

    it("finds a final class method by name and by its mangled symbol, also with the Mach-O `_`", async () => {
      const byName = await resolve(swiftHook("class", "MastgSwiftService", "token"));
      const bySymbol = await resolve(swiftHook("class", "MastgSwiftService", "$s10MASTestApp17MastgSwiftServiceC5tokenSSyF"));
      const byPrefixedSymbol = await resolve(swiftHook("class", "MastgSwiftService", "_$s10MASTestApp17MastgSwiftServiceC5tokenSSyF"));

      expect(targetsOf(byName.hooks)).toEqual([`${SERVICE}.token()`]);
      expect(bySymbol.hooks!.map((hook) => [describeSwiftHook(hook), hook.mangledSymbol, hook.returns?.type])).toEqual([
        [`${SERVICE}.token()`, "$s10MASTestApp17MastgSwiftServiceC5tokenSSyF", "Swift.String"],
      ]);
      expect(byName.hooks![0].address).toEqual(bySymbol.hooks![0].address);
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

    it("resolves Apple framework methods with resilient structs, Optionals, C option sets, and generics", async () => {
      const symKey = await resolve(swiftHook("struct", "CryptoKit.SymmetricKey", "init(size:)"));
      const urlInit = await resolve(swiftHook("struct", "Foundation.URL", "init(string:)"));
      const md5Init = await resolve(swiftHook("struct", "Insecure.MD5", "init()"));
      const md5Finalize = await resolve(swiftHook("struct", "Insecure.MD5", "finalize"));
      const dataWrite = await resolve(swiftHook("struct", "Foundation.Data", "write(to:options:)"));
      const hmac = await resolve(swiftHook("struct", "CryptoKit.HMAC", "authenticationCode(for:using:)"));
      const analyticsInit = await resolve(swiftHook("class", "MastgSDK.MastgAnalytics", "init(apiKey:)"));
      const analyticsTrack = await resolve(swiftHook("class", "MastgSDK.MastgAnalytics", "track(event:properties:)"));
      const vaultStore = await resolve(swiftHook("enum", "MastgSDK.MastgTokenVault", "store(token:account:)"));

      expect(symKey.hooks!.map((h) => [describeSwiftHook(h), h.returns?.type])).toEqual([
        ["CryptoKit.SymmetricKey.init(size:)", "CryptoKit.SymmetricKey"],
      ]);
      expect(urlInit.hooks![0].params.map((p) => [p.type, p.name])).toEqual([["Swift.String", "string"]]);
      expect(urlInit.hooks![0].returns?.type).toBe("Swift.Optional<Foundation.URL>");
      expect([...(md5Init.hooks ?? []), ...(md5Finalize.hooks ?? [])].map((h) => [describeSwiftHook(h), h.returns?.type])).toEqual([
        ["CryptoKit.Insecure.MD5.init()", "CryptoKit.Insecure.MD5"],
        ["CryptoKit.Insecure.MD5.finalize()", "CryptoKit.Insecure.MD5Digest"],
      ]);
      expect(dataWrite.hooks!.map((h) => [describeSwiftHook(h), h.throws])).toEqual([["Foundation.Data.write(to:options:)", true]]);
      expect(targetsOf(hmac.hooks)).toContain("CryptoKit.HMAC.authenticationCode(for:using:)");
      expect([targetsOf(analyticsInit.hooks), targetsOf(analyticsTrack.hooks), targetsOf(vaultStore.hooks)]).toEqual([
        ["MastgSDK.MastgAnalytics.init(apiKey:)"],
        ["MastgSDK.MastgAnalytics.track(event:properties:)"],
        ["MastgSDK.MastgTokenVault.store(token:account:)"],
      ]);
    });

    it("skips a method with another number of params than it takes", async () => {
      const params = normalizeInputSwiftParams(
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

    it("hooks only the overload its params select, and decodes them as the symbol's types", async () => {
      const number = normalizeInputSwiftParams([["Int", "number"]], DEFAULT_DECODER_SETTINGS);
      const text = normalizeInputSwiftParams([["String", "text"]], DEFAULT_DECODER_SETTINGS);

      const all = await resolve(swiftHook("class", "MastgSwiftService", "format(_:)"));
      const one = await resolve(swiftHook("class", "MastgSwiftService", "format(_:)", { params: text }));
      const other = await resolve(swiftHook("class", "MastgSwiftService", "format(_:)", { params: number }));

      const describeHooks = (hooks: SwiftHook[] | null) =>
        (hooks ?? []).map((hook) => [hook.methodSymbol, hook.params.map((param) => [param.type, param.name])]).sort();
      expect(describeHooks(all.hooks)).toEqual([
        [`${SERVICE}.format(Swift.Int) -> Swift.String`, [["Swift.Int", undefined]]],
        [`${SERVICE}.format(Swift.String) -> Swift.String`, [["Swift.String", undefined]]],
      ]);
      expect(describeHooks(one.hooks)).toEqual([[`${SERVICE}.format(Swift.String) -> Swift.String`, [["Swift.String", "text"]]]]);
      expect(describeHooks(other.hooks)).toEqual([[`${SERVICE}.format(Swift.Int) -> Swift.String`, [["Swift.Int", "number"]]]]);
      expect([...all.warnings, ...one.warnings, ...other.warnings]).toEqual([]);
    });

    it("warns about params that no method takes, with the types each one takes", async () => {
      const flag = normalizeInputSwiftParams([["Bool", "flag"]], DEFAULT_DECODER_SETTINGS);

      const { hooks, warnings } = await resolve(swiftHook("class", "MastgSwiftService", "format(_:)", { params: flag }));

      expect(hooks).toBeNull();
      expect(warnings.filter((warning) => warning.startsWith("Skipping")).sort()).toEqual([
        `Skipping '${SERVICE}.format(Swift.Int) -> Swift.String' for the overload (Bool): param 1 'flag' is declared as 'Bool', but the method takes 'Swift.Int'`,
        `Skipping '${SERVICE}.format(Swift.String) -> Swift.String' for the overload (Bool): param 1 'flag' is declared as 'Bool', but the method takes 'Swift.String'`,
      ]);
    });

    it("names a param by its argument label unless the param declares a name", async () => {
      const params = normalizeInputSwiftParams(["String", { type: "String", name: "secret", settings: { maxLength: 3 } }], DEFAULT_DECODER_SETTINGS);

      const { hooks } = await resolve(swiftHook("class", "MastgSwiftService", "authenticate(user:password:)", { params }));

      expect(hooks![0].params.map((param) => [param.type, param.name, param.direction, param.settings.maxLength])).toEqual([
        ["Swift.String", "user", "in", DEFAULT_DECODER_SETTINGS.maxLength],
        ["Swift.String", "secret", "in", 3],
      ]);
    });

    it("waits for a type that isn't loaded, and warns that it does", async () => {
      const manager = new SwiftHookManager(stackTrace, {} as AgentContext);
      const warnSpy = spyOn(logger, "warn");

      const [resolution] = await manager.resolveHooks([swiftHook("class", "FrookyTypeThatIsNeverLoaded", "anything")]);
      const messages = warnSpy.mock.calls.map(([message]) => String(message));
      warnSpy.mockRestore();

      expect(isWaiting(await resolution)).toBeTruthy();
      expect(messages).toEqual([
        "No loaded Swift class matches 'FrookyTypeThatIsNeverLoaded': its hooks wait until a module that has it loads. Check its name if the app has loaded it already.",
      ]);
    });

    const MISSING_METHOD = "frookyMethodThatDoesNotExist";

    it("resolves a type once the module that has it loads", async () => {
      const framework = unloadedSwiftFramework();
      const manager = new SwiftHookManager(stackTrace, {} as AgentContext);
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

    it("matches wildcard type patterns on qualified and suffix names", async () => {
      const foundationUrls = await resolve(swiftHook("struct", "Foundation.URL*", "init(string:)"));
      const checksums = await resolve(swiftHook("struct", "*Checksum", "of"));

      expect(targetsOf(foundationUrls.hooks)).toEqual(["Foundation.URL.init(string:)", "Foundation.URLComponents.init(string:)"]);
      expect(targetsOf(checksums.hooks)).toEqual([`${CHECKSUM}.of(_:)`]);
    });

    it("installs mangled-symbol and concrete type hooks before wildcard type groups when laterHooks is given", async () => {
      const manager = new SwiftHookManager(stackTrace, {} as AgentContext);
      const infoSpy = spyOn(logger, "info");
      let resolved: (SwiftHook[] | null)[] = [];
      try {
        const resolutions = await manager.resolveHooks(
          [
            swiftHook("struct", "*Checksum", "of"),
            swiftHook("struct", "MastgTest", "passInt32"),
            swiftHook("class", "MastgSwiftService", "$s10MASTestApp17MastgSwiftServiceC5tokenSSyF"),
          ],
          undefined,
          { wanted: () => true, installed: () => {}, onRemoved: () => {} },
        );
        resolved = await resultsOf(resolutions);
        const hookedLogs = infoSpy.mock.calls.map(([msg]) => String(msg)).filter((msg) => msg.startsWith("Hooked "));
        expect(hookedLogs).toEqual([`Hooked ${SERVICE}.token()`, `Hooked ${STRUCT}.passInt32(_:)`, `Hooked ${CHECKSUM}.of(_:)`]);
        for (const hooks of resolved) {
          expect(manager.registerHooks(hooks!)).toBe(hooks!.length);
        }
        expect(infoSpy.mock.calls.map(([msg]) => String(msg)).filter((msg) => msg.startsWith("Hooked "))).toHaveLength(3);
      } finally {
        infoSpy.mockRestore();
        manager.unregisterHooks(resolved.flatMap((hooks) => hooks ?? []));
      }
    });
  });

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
      expect([event.swiftType, event.swiftKind, event.method, event.methodType]).toEqual([STRUCT, "struct", "passInt32(_:)", "static"]);
      expect(String(event.symbol)).toMatch(/^\$s10MASTestApp9MastgTestV9passInt32/);
      expect(event.argsIn!.map((arg) => [arg.type, arg.value])).toEqual([["Swift.Int32", 2147483647]]);
      expect(event.returnValue!.value).toBe(2147483647);
      expect(event.hashCode).toBeUndefined();
    });

    it("decodes a Swift.String and a Swift.Character argument and return value", async () => {
      const strings = await eventsOf(swiftHook("struct", "MastgTest", "passString"), (address) =>
        new NativeFunction(address, ["uint64", "uint64"], ["uint64", "uint64"])(...smallString("Welcome OWASP")),
      );
      const chars = await eventsOfCallers(swiftHook("enum", CATALOG, "passCharacter"), ["callCharacter"]);

      expect(strings[0].argsIn!.map((arg) => [arg.type, arg.value])).toEqual([["Swift.String", "Welcome OWASP"]]);
      expect(strings[0].returnValue!.value).toBe("Welcome OWASP");
      expect(chars[0].argsIn).toEqual([{ type: "Swift.Character", value: "A" }]);
      expect(chars[0].returnValue).toEqual({ type: "Swift.Character", value: "A" });
    });

    it("decodes the argument and return value of a static method of a nested type", async () => {
      const events = await eventsOf(swiftHook("struct", "Legacy.Checksum", "of"), (address) =>
        new NativeFunction(address, "int64", ["uint64", "uint64"])(...smallString("frooky")),
      );

      const event = events[0];
      expect([event.swiftType, event.swiftKind, event.method, event.methodType]).toEqual([CHECKSUM, "struct", "of(_:)", "static"]);
      expect(event.argsIn!.map((arg) => [arg.type, arg.value])).toEqual([["Swift.String", "frooky"]]);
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
      "decodes the Double of Foundation.Date.init(timeIntervalSinceNow:) and the Date it returns at x8",
      async () => {
        const call = await apiEvent(
          swiftHook("struct", "Foundation.Date", "init(timeIntervalSinceNow:)"),
          "callDate",
          (e) => e.argsIn?.[0]?.value === 60,
        );

        expect(call?.argsIn).toEqual([{ type: "Swift.Double", name: "timeIntervalSinceNow", value: 60 }]);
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
          [["frooky"], "frooky"],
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

    it("decodes an Array, a Set, and a Dictionary", async () => {
      const strings = await eventsOfCallers(swiftHook("enum", CATALOG, "passStringArray"), ["callStringArray"]);
      const ints = await eventsOfCallers(swiftHook("enum", CATALOG, "passArray"), ["callArray"]);
      const setEvents = await eventsOfCallers(swiftHook("enum", CATALOG, "passSet"), ["callSet"]);
      const dictEvents = await eventsOfCallers(swiftHook("enum", CATALOG, "passDictionary"), ["callDictionary"]);

      expect([valuesOf(strings), valuesOf(ints)]).toEqual([
        [[[["a", "frooky"]], ["a", "frooky"]]],
        [[[CATALOG_INTS.slice(0, 2)], CATALOG_INTS.slice(0, 2)]],
      ]);
      expect((setEvents[0].argsIn![0].value as string[]).slice().sort()).toEqual(CATALOG_INTS.slice(0, 2));
      expect(dictEvents[0].argsIn![0].value).toEqual({ [CATALOG_INTS[0]]: CATALOG_INTS[1] });
    });

    it(
      "decodes integers of each width and sign, a Bool, a Double, a Float and a String",
      async () => {
        const values: [method: string, caller: string, value: unknown][] = [
          ["passInt", "callInt", CATALOG_INT_1],
          ["passInt8", "callInt8", -2],
          ["passInt16", "callInt16", -4],
          ["passInt32", "callInt32", -3],
          ["passInt64", "callInt64", CATALOG_INT_1],
          ["passUInt", "callUInt", "9946773765235542529"],
          ["passUInt8", "callUInt8", 250],
          ["passBool", "callBool", true],
          ["passDouble", "callDouble", 1.5],
          ["passFloat", "callFloat", 2.5],
          ["passString", "callString", "frooky"],
        ];

        const decoded: unknown[] = [];
        for (const [method, caller] of values) decoded.push(valuesOf(await eventsOfCallers(swiftHook("enum", CATALOG, method), [caller])));

        expect(decoded).toEqual(values.map(([, , value]) => [[[value], value]]));
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "decodes plain values of a function as through the bridge, and leaves the other functions to the bridge",
      async () => {
        if (Process.arch !== "arm64") return;
        const callersOf: Record<string, string[]> = {
          Payload: ["callPayloadRatio", "callPayloadPair"],
          Date: ["callPassDate"],
          URL: ["callPassURL"],
        };
        const plain = [
          ...["Int", "Int8", "Int16", "Int32", "Int64", "UInt", "UInt8", "Bool", "Double", "Float", "String"],
          ...["IntDoubleInt", "DoubleIntInt", "BoolStringDouble", "Data", "Array", "StringArray"],
          ...["OptionalInt", "OptionalInt32", "OptionalDouble", "OptionalString", "OptionalData", "OptionalBox"],
          ...["Character", "Color", "Tuple", "FourInts", "FiveInts", "Set", "Dictionary", "Box"],
          ...["Pair32", "Flags", "Labeled", "OptionalMixed", "OptionalColor", "Payload", "Date", "URL"],
        ];
        for (const name of plain) {
          const { address, signature } = (await resolve(swiftHook("enum", CATALOG, `pass${name}`))).hooks![0];
          const callers = callersOf[name] ?? (name.startsWith("Optional") ? [`call${name}`, `call${name}None`] : [`call${name}`]);
          for (const caller of callers) {
            const [call, ours, bridged] = [await appCaller("enum", CATALOG, caller), [] as unknown[], [] as unknown[]];
            const decoded = (value: unknown, type: string) => decodeSwiftValue(value, type, DEFAULT_DECODER_SETTINGS);
            const callbacksFor = (values: unknown[]) => ({
              onEnter: (args: unknown[]) => void values.push(args.map((arg, i) => decoded(arg, signature.argTypeNames[i]))),
              onLeave: (returnValue: unknown) => void values.push(decoded(returnValue, signature.retTypeName)),
            });
            const listeners = [
              attachToPlainFunction(address, signature, callbacksFor(ours)),
              Swift.Interceptor.attach(address, callbacksFor(bridged)),
            ];
            try {
              await untilHooked(call, () => ours.length > 0 && bridged.length > 0);
            } finally {
              for (const listener of listeners) listener?.detach();
            }
            expect([caller, ...ours.slice(-2)]).toEqual([caller, ...bridged.slice(-2)]);
          }
        }

        for (const name of ["Inout", "Async", "NineInts", "NineDoubles", "Generic"]) {
          const { address, signature } = (await resolve(swiftHook("enum", CATALOG, `pass${name}`))).hooks![0];
          expect([name, attachToPlainFunction(address, signature, {})]).toEqual([name, undefined]);
        }
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it("decodes a struct of four Ints, in four x registers", async () => {
      const value = Object.fromEntries(["a", "b", "c", "d"].map((field, i) => [field, CATALOG_INTS[i]]));

      const events = await eventsOfCallers(swiftHook("enum", CATALOG, "passFourInts"), ["callFourInts"]);

      expect(valuesOf(events)).toEqual([[[value], value]]);
    });

    it("decodes Ints, Doubles, a Bool and a String in each order, from the x and d registers they take", async () => {
      const intDoubleInt = await eventsOfCallers(swiftHook("enum", CATALOG, "passIntDoubleInt"), ["callIntDoubleInt"]);
      const doubleIntInt = await eventsOfCallers(swiftHook("enum", CATALOG, "passDoubleIntInt"), ["callDoubleIntInt"]);
      const boolStringDouble = await eventsOfCallers(swiftHook("enum", CATALOG, "passBoolStringDouble"), ["callBoolStringDouble"]);

      expect([valuesOf(intDoubleInt), valuesOf(doubleIntInt), valuesOf(boolStringDouble)]).toEqual([
        [[[CATALOG_INT_1, 1.5, CATALOG_INTS[1]], CATALOG_INTS[1]]],
        [[[1.5, CATALOG_INT_1, CATALOG_INTS[1]], CATALOG_INTS[1]]],
        [[[true, "frooky", 1.5], 1.5]],
      ]);
    });

    it("decodes a class instance as its reference", async () => {
      const events = await eventsOfCallers(swiftHook("enum", CATALOG, "passBox"), ["callBox"]);

      expect(events[0].argsIn![0].type).toBe(`${TARGET_APP}.MastgBox`);
      expect(String(events[0].argsIn![0].value)).toMatch(/^0x[0-9a-f]+$/);
      expect(events[0].returnValue?.value).toBe(events[0].argsIn![0].value);
    });

    it("decodes a closure as the address of its function, and the value it returns", async () => {
      const events = await eventsOfCallers(swiftHook("enum", CATALOG, "passClosure"), ["callClosure"]);

      expect(String(events[0].argsIn![0].value)).toMatch(/^0x[0-9a-f]+$/);
      expect(events[0].returnValue?.value).toBe("42");
    });

    it("decodes an inout argument the function doesn't change, on entry and on leave", async () => {
      const events = await eventsOfCallers(swiftHook("enum", CATALOG, "passInout"), ["callInout"]);

      expect([events[0].argsIn, events[0].argsOut, events[0].returnValue?.value]).toEqual([
        [{ type: "Swift.Int", value: CATALOG_INT_1 }],
        [{ type: "Swift.Int", value: CATALOG_INT_1 }],
        CATALOG_INT_1,
      ]);
    });

    it(
      "decodes the Arrays of MastgTest element by element, each by the size of its element type",
      async () => {
        const values: [method: string, caller: string, value: unknown][] = [
          ["passBoolArray", "callBoolArray", [true, false]],
          ["passInt8Array", "callInt8Array", [-2, 127]],
          ["passInt16Array", "callInt16Array", [-4, 32767]],
          ["passInt32Array", "callInt32Array", [-3, 2147483647]],
          ["passInt64Array", "callInt64Array", ["-1", "9223372036854775807"]],
          ["passFloatArray", "callFloatArray", [2.5, -0.5]],
          ["passDoubleArray", "callDoubleArray", [1.5, -2.25]],
          ["passCharArray", "callCharArray", ["x", "é"]],
          ["passList", "callList", ["a", "b", "c"]],
        ];

        const decoded: unknown[] = [];
        for (const [method, caller] of values) {
          decoded.push(valuesOf(await eventsOfCallers(swiftHook("struct", STRUCT, method), [caller], STRUCT, "struct")));
        }

        expect(decoded).toEqual(values.map(([, , value]) => [[[value], value]]));
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "decodes the Character, Dictionary, Set, enum, labeled tuple and Objective-C object of MastgTest",
      async () => {
        const char = await eventsOfCallers(swiftHook("struct", STRUCT, "passChar"), ["callChar"], STRUCT, "struct");
        const map = await eventsOfCallers(swiftHook("struct", STRUCT, "passMap"), ["callMap"], STRUCT, "struct");
        const set = await eventsOfCallers(swiftHook("struct", STRUCT, "passSet"), ["callSet"], STRUCT, "struct");
        const direction = await eventsOfCallers(swiftHook("struct", STRUCT, "passEnum"), ["callEnum"], STRUCT, "struct");
        const user = await eventsOfCallers(swiftHook("struct", STRUCT, "echoUser"), ["callEchoUser"], STRUCT, "struct");
        const decimal = await eventsOfCallers(swiftHook("struct", STRUCT, "passDecimalNumber"), ["callDecimalNumber"], STRUCT, "struct");

        expect([valuesOf(char), valuesOf(map), valuesOf(set), valuesOf(direction), valuesOf(user)]).toEqual([
          [[["é"], "é"]],
          [[[{ key: "value" }], { key: "value" }]],
          [[[["a"]], ["a"]]],
          [[["north"], "north"]],
          [[[{ name: "admin", isAdmin: true }], { name: "admin", isAdmin: true }]],
        ]);
        expect(direction[0].argsIn![0].type).toBe(`${STRUCT}.Direction`);
        expect([decimal[0].argsIn, decimal[0].returnValue]).toEqual([
          [{ type: "__C.NSDecimalNumber", value: { type: "NSDecimalNumber", value: "3.141592653589793238462643383" } }],
          { type: "__C.NSDecimalNumber", value: { type: "NSDecimalNumber", value: "3.141592653589793238462643383" } },
        ]);
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it("decodes generic functions, constrained generic parameters, and generic CryptoKit HMAC", async () => {
      const generic = await eventsOfCallers(swiftHook("enum", CATALOG, "passGeneric"), ["callGeneric"]);
      const hashable = await eventsOfCallers(swiftHook("enum", CATALOG, "passHashable"), ["callHashable"]);
      const dataProto = await eventsOfCallers(swiftHook("enum", CATALOG, "passDataProtocol"), ["callDataProtocol"]);
      const dataProtoAsHex = await eventsOfCallers(
        swiftHook("enum", CATALOG, "passDataProtocol", {
          params: normalizeInputSwiftParams([["Data", "plaintext"]], { ...DEFAULT_DECODER_SETTINGS, byteFormat: "hex" }),
          returns: { ...DEFAULT_DECODER_SETTINGS, byteFormat: "hex" },
        }),
        ["callDataProtocol"],
      );
      const hmac = await apiEvent(
        swiftHook("struct", "CryptoKit.HMAC", "authenticationCode(for:using:)"),
        "callHMAC",
        (e) => e.argsIn?.[0]?.value === "frooky",
      );

      expect([valuesOf(generic), valuesOf(hashable), valuesOf(dataProto), valuesOf(dataProtoAsHex)]).toEqual([
        [[[CATALOG_INT_1], CATALOG_INT_1]],
        [[[CATALOG_INT_1], CATALOG_INT_1]],
        [[["frooky"], "frooky"]],
        [[["0x66726f6f6b79"], "0x66726f6f6b79"]],
      ]);
      expect(generic[0].argsIn).toEqual([{ type: "Swift.Int", value: CATALOG_INT_1 }]);
      expect(dataProtoAsHex[0].argsIn).toEqual([{ type: "Foundation.Data", name: "plaintext", value: "0x66726f6f6b79" }]);
      expect(dataProtoAsHex[0].returnValue).toEqual({ type: "Foundation.Data", value: "0x66726f6f6b79" });
      expect([hmac?.swiftType, hmac?.argsIn?.[0], hmac?.returnValue?.type, typeof hmac?.returnValue?.value]).toEqual([
        "CryptoKit.HMAC<CryptoKit.SHA256>",
        { type: "Foundation.Data", name: "for", value: "frooky" },
        "CryptoKit.HashedAuthenticationCode<CryptoKit.SHA256>",
        "object",
      ]);
    });

    it("decodes opaque and class-only existentials", async () => {
      const shape = await eventsOfCallers(swiftHook("enum", CATALOG, "passExistential"), ["callExistential"]);
      const named = await eventsOfCallers(swiftHook("enum", CATALOG, "passClassExistential"), ["callClassExistential"]);

      expect(valuesOf(shape)).toEqual([[[{ side: CATALOG_INT_1 }], { side: CATALOG_INT_1 }]]);
      expect(String(named[0].argsIn![0].value)).toMatch(/^0x[0-9a-f]+$/);
      expect(named[0].returnValue?.value).toBe(named[0].argsIn![0].value);
    });

    it("decodes arguments passed on the stack and aggregates straddling x7 and sp", async () => {
      const nineInts = await eventsOfCallers(swiftHook("enum", CATALOG, "passNineInts"), ["callNineInts"]);
      const nineDoubles = await eventsOfCallers(swiftHook("enum", CATALOG, "passNineDoubles"), ["callNineDoubles"]);
      const straddling = await eventsOfCallers(swiftHook("enum", CATALOG, "passSevenIntsAndPair"), ["callSevenIntsAndPair"]);

      expect(valuesOf(nineInts)).toEqual([[CATALOG_INTS, CATALOG_INTS[8]]]);
      expect(valuesOf(nineDoubles)).toEqual([[[1.5, 2.5, 3.5, 4.5, 5.5, 6.5, 7.5, 8.5, 9.5], 9.5]]);
      expect(valuesOf(straddling)).toEqual([[[...CATALOG_INTS.slice(0, 7), { a: CATALOG_INTS[7], b: CATALOG_INTS[8] }], CATALOG_INTS[8]]]);
    });

    it("records return values and thrown errors of a throwing function", async () => {
      const events = await eventsOfCallers(swiftHook("enum", CATALOG, "passThrowing"), ["callThrowingReturns", "callThrowingThrows"]);

      expect([events[0].returnValue?.value, events[0].exception]).toEqual([CATALOG_INT_1, undefined]);
      expect(events[1].returnValue).toBeUndefined();
      expect(String(events[1].exception)).toMatch(/MastgAbiError/);
    });

    it("records an async function's argument and return value when it completes after suspending", async () => {
      const events = await eventsOfCallers(swiftHook("enum", CATALOG, "passAsync"), ["callAsync"]);

      expect(valuesOf(events)).toEqual([[[CATALOG_INT_1], CATALOG_INT_1]]);
    });

    // Without a jailbreak only.
    it("records an async call without its result, with one warning, if its continuation can't be hooked", async () => {
      if (canCompileCModule) return;
      const { hooks } = await resolve(swiftHook("enum", CATALOG, "passAsync"));
      const call = await appCaller("enum", CATALOG, "callAsync");
      const events: SwiftHookEvent[] = [];
      const manager = new SwiftHookManager(stackTrace, { addEventToLog: (event: SwiftHookEvent) => events.push(event) } as unknown as AgentContext);
      const resumeParentOf = (context: CpuContext) => (context as Arm64CpuContext).x22.add(8);
      const continuations = new Map<number, NativePointer>();
      const malloc = Module.getGlobalExportByName("malloc");
      // Listeners run in the order they are attached, so only frooky sees the wrong continuation.
      const before = Interceptor.attach(hooks![0].address, function () {
        const resumeParent = resumeParentOf(this.context);
        continuations.set(this.threadId, resumeParent.readPointer());
        resumeParent.writePointer(malloc);
      });
      const warnSpy = spyOn(logger, "warn");
      let after: InvocationListener | undefined;
      try {
        manager.registerHooks(hooks!);
        after = Interceptor.attach(hooks![0].address, function () {
          resumeParentOf(this.context).writePointer(continuations.get(this.threadId)!);
        });
        Interceptor.flush();
        call();
        call();
        await untilHooked(
          () => undefined,
          () => events.length >= 2,
        );

        expect(valuesOf(events)).toEqual([
          [[CATALOG_INT_1], undefined],
          [[CATALOG_INT_1], undefined],
        ]);
        expect(warnSpy.mock.calls.map(([message]) => /without their result/.test(String(message)))).toEqual([true]);
      } finally {
        warnSpy.mockRestore();
        before.detach();
        after?.detach();
        manager.unregisterHooks(hooks!);
      }
    });

    it("records return values and thrown errors of an async throwing function", async () => {
      const events = await eventsOfCallers(swiftHook("enum", CATALOG, "passAsyncThrowing"), ["callAsyncThrowingReturns", "callAsyncThrowingThrows"]);
      const returned = events.find((event) => event.returnValue !== undefined);
      const thrown = events.find((event) => event.exception !== undefined);

      expect(returned?.returnValue?.value).toBe(CATALOG_INT_1);
      expect(thrown?.returnValue).toBeUndefined();
      expect(String(thrown?.exception)).toMatch(/MastgAbiError/);
    });

    it("records what an async function returns in memory, as a generic value and in d registers", async () => {
      const struct = await eventsOfCallers(swiftHook("enum", CATALOG, "passAsyncFiveInts"), ["callAsyncFiveInts"]);
      const generic = await eventsOfCallers(swiftHook("enum", CATALOG, "passAsyncGeneric"), ["callAsyncGeneric"]);
      const double = await eventsOfCallers(swiftHook("enum", CATALOG, "passAsyncDouble"), ["callAsyncDouble"]);

      for (const [event] of [struct, generic, double]) expect(event.returnValue?.value).toEqual(event.argsIn![0].value);
      expect(valuesOf(generic)).toEqual([[[CATALOG_INT_1], CATALOG_INT_1]]);
      expect(valuesOf(double)).toEqual([[[1.5], 1.5]]);
      expect(Object.values(struct[0].returnValue!.value as object)).toEqual(CATALOG_INTS.slice(0, 5));
    });

    it("records an async function that never suspends, and one that awaits another hooked one", async () => {
      const immediate = await eventsOfCallers(swiftHook("enum", CATALOG, "passAsyncImmediate"), ["callAsyncImmediate"]);
      const nested = await eventsOf(
        swiftHook("enum", CATALOG, "passAsync*"),
        await appCaller("enum", CATALOG, "callAsyncNested"),
        (events) => events.length >= 2,
      );

      expect(valuesOf(immediate)).toEqual([[[CATALOG_INT_1], CATALOG_INT_1]]);
      expect(valuesOf(nested).slice(0, 2)).toEqual([
        [[CATALOG_INT_1], CATALOG_INT_1],
        [[CATALOG_INT_1], CATALOG_INT_1],
      ]);
    });

    it("records the result of each of many async calls at once", async () => {
      const call = await appCaller("enum", CATALOG, "callAsyncMany");
      // Only one batch, so that a lost call isn't hidden by one of the next batch.
      let started = false;
      const events = await eventsOf(
        swiftHook("enum", CATALOG, "passAsyncIndex"),
        () => {
          if (!started) call();
          started = true;
        },
        (recorded) => recorded.length >= 100,
      );

      expect(events.filter((event) => event.returnValue?.value !== event.argsIn![0].value)).toEqual([]);
      expect(new Set(events.map((event) => event.argsIn![0].value)).size).toBe(100);
    });

    it("decodes Foundation's Data as text when printable, a Date as ISO 8601 and a URL, passed by address, as its absolute string", async () => {
      const data = await eventsOfCallers(swiftHook("enum", CATALOG, "passData"), ["callData"]);
      const date = await eventsOfCallers(swiftHook("enum", CATALOG, "passDate"), ["callPassDate"]);
      const url = await eventsOfCallers(swiftHook("enum", CATALOG, "passURL"), ["callPassURL"]);

      expect([valuesOf(data), valuesOf(date), valuesOf(url)]).toEqual([
        [[["frooky"], "frooky"]],
        [[["2001-01-01T00:00:01.500Z"], "2001-01-01T00:00:01.500Z"]],
        [[["https://mas.owasp.org/MASTG/"], "https://mas.owasp.org/MASTG/"]],
      ]);
    });

    it("decodes Foundation's Data with decoder: hex up to maxLength bytes", async () => {
      const returns = { ...DEFAULT_DECODER_SETTINGS, decoder: "hex" as const, maxLength: 3 };
      const events = await eventsOfCallers(
        swiftHook("enum", CATALOG, "passData", { params: normalizeInputSwiftParams(["Data"], DEFAULT_DECODER_SETTINGS), returns }),
        ["callData"],
      );

      expect(events[0].returnValue).toEqual({ type: "Foundation.Data", value: "0x66726f..." });
    });

    it("decodes an inout argument on entry and on leave", async () => {
      const events = await eventsOfCallers(swiftHook("enum", CATALOG, "passInoutIncrement"), ["callInoutIncrement"]);

      expect([events[0].argsIn, events[0].argsOut]).toEqual([
        [{ type: "Swift.Int", value: CATALOG_INT_1 }],
        [{ type: "Swift.Int", value: CATALOG_INTS[1] }],
      ]);
    });

    it("decodes an inout argument on entry and on leave also when its param is declared", async () => {
      const params = normalizeInputSwiftParams([["inout Int", "counter"]], DEFAULT_DECODER_SETTINGS);

      const events = await eventsOfCallers(swiftHook("enum", CATALOG, "passInoutIncrement", { params }), ["callInoutIncrement"]);

      expect([events[0].argsIn, events[0].argsOut]).toEqual([
        [{ type: "Swift.Int", name: "counter", value: CATALOG_INT_1 }],
        [{ type: "Swift.Int", name: "counter", value: CATALOG_INTS[1] }],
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

        expect([components?.argsIn, components?.returnValue?.type]).toEqual([
          [{ type: "Swift.String", name: "string", value: "https://mas.owasp.org/api" }],
          "Swift.Optional<Foundation.URLComponents>",
        ]);
        expect(String(components?.returnValue?.value)).toMatch(/mas\.owasp\.org/);
        expect(item?.argsIn?.map((arg) => arg.value)).toEqual(["api_key", "s3cr3t"]);
        expect(String(item?.returnValue?.value)).toMatch(/s3cr3t/);
        expect(request?.argsIn?.map((arg) => [arg.name, arg.value])).toEqual([
          ["url", "https://mas.owasp.org/api?api_key=s3cr3t"],
          ["cachePolicy", "1"],
          ["timeoutInterval", 30],
        ]);
        expect(String(request?.returnValue?.value)).toMatch(/api_key=s3cr3t/);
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
      "decodes the file Foundation.Data.init(contentsOf:options:) reads and its contents as text",
      async () => {
        const event = await apiEvent(swiftHook("struct", "Foundation.Data", "init(contentsOf:options:)"), "callReadFile", (e) =>
          String(firstArg(e)).endsWith("/frooky-read.txt"),
        );

        expect([event?.argsIn?.[1]?.value, event?.returnValue]).toEqual(["0", { type: "Foundation.Data", value: "frooky file" }]);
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

        expect(event?.returnValue).toEqual({ type: "Swift.Optional<Foundation.Data>", value: "frooky" });
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    // Apple's frameworks have only the dispatch thunk's symbol (`...Tj`) for this method on a device, and both in the simulator.
    for (const method of ["encode(_:)", "$s10Foundation11JSONEncoderC6encodeyAA4DataVxKSERzlFTj"]) {
      it(
        `decodes the value Foundation.JSONEncoder encodes and the JSON it returns, hooked as ${method}`,
        async () => {
          const event = await apiEvent(
            swiftHook("class", "Foundation.JSONEncoder", method),
            "callJSONEncoder",
            (e) => e.returnValue?.value === '{"token":"frooky-token","user":"admin"}',
          );

          expect(firstArg(event!)).toEqual({ token: "frooky-token", user: "admin" });
        },
        RECORD_TEST_TIMEOUT_MS,
      );
    }

    it(
      "decodes the string Foundation.UUID.init(uuidString:) parses and the UUID it returns",
      async () => {
        const uuid = "E621E1F8-C36C-495A-93FC-0C247A3E6E5F";
        const event = await apiEvent(swiftHook("struct", "Foundation.UUID", "init(uuidString:)"), "callUUID", (e) => firstArg(e) === uuid);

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
          (e) => e.returnValue?.value === "frooky secret",
        );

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
          swiftHook("enum", "CryptoKit.AES.GCM", "open(_:using:)", {
            params: normalizeInputSwiftParams(["AES.GCM.SealedBox", "SymmetricKey"], DEFAULT_DECODER_SETTINGS),
            returns: { ...DEFAULT_DECODER_SETTINGS, decoder: "string" },
          }),
          "callAESGCMOpen",
          (e) => e.returnValue?.value === "frooky secret",
        );
        expect(openEvent?.returnValue).toEqual({ type: "Foundation.Data", value: "frooky secret" });

        const base64Event = await apiEvent(
          swiftHook("struct", "Foundation.Data", "init(base64Encoded:options:)", {
            params: normalizeInputSwiftParams(["String", "Data.Base64DecodingOptions"], DEFAULT_DECODER_SETTINGS),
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

        expect(event?.argsIn?.map((arg) => [arg.type, arg.name, arg.value])).toEqual([
          ["Foundation.Calendar.Component", "byAdding", "day"],
          ["Swift.Int", "value", "7"],
          ["Foundation.Date", "to", "2001-01-01T00:00:00.000Z"],
          ["Swift.Bool", "wrappingComponents", false],
        ]);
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
          [{ type: "__C.NSDataBase64EncodingOptions", name: "options", value: "33" }],
          { type: "Swift.String", value: "ZnJvb2t5IGtleQ==" },
        ]);
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "decodes embedded framework methods whose mangled type names use word substitutions",
      async () => {
        const initEvent = await apiEvent(
          swiftHook("class", "MastgSDK.MastgAnalytics", "init(apiKey:)"),
          "callAnalytics",
          (e) => firstArg(e) === "frooky-api-key",
        );
        const trackEvent = await apiEvent(
          swiftHook("class", "MastgSDK.MastgAnalytics", "track(event:properties:)"),
          "callAnalytics",
          (e) => firstArg(e) === "login",
        );
        const vaultEvent = await apiEvent(
          swiftHook("enum", "MastgSDK.MastgTokenVault", "store(token:account:)"),
          "callTokenVault",
          (e) => firstArg(e) === "frooky-token",
        );

        expect(initEvent?.argsIn).toEqual([{ type: "Swift.String", name: "apiKey", value: "frooky-api-key" }]);
        expect(String(initEvent?.returnValue?.value)).toMatch(/^0x[0-9a-f]+$/);
        expect(initEvent?.hashCode).toBe(trackEvent?.hashCode);
        expect([trackEvent?.argsIn, trackEvent?.returnValue]).toEqual([
          [
            { type: "Swift.String", name: "event", value: "login" },
            { type: "Swift.Dictionary<Swift.String, Swift.String>", name: "properties", value: { user: "admin" } },
          ],
          { type: "Swift.Bool", value: true },
        ]);
        expect([vaultEvent?.methodType, vaultEvent?.argsIn, vaultEvent?.returnValue]).toEqual([
          "static",
          [
            { type: "Swift.String", name: "token", value: "frooky-token" },
            { type: "Swift.String", name: "account", value: "admin" },
          ],
          { type: "Swift.String", value: "vault/admin/12" },
        ]);
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it("records one event when __allocating_init delegates to init on an unoptimized class", async () => {
      const [boxFn] = (await resolve(swiftHook("struct", "MastgTest", "box"))).hooks!;
      const makeBox = new NativeFunction(boxFn.address, "pointer", []);

      const events = await eventsOf(swiftHook("class", "MastgBox", "init(value:)"), () => makeBox());

      expect(events).toHaveLength(1);
      expect([events[0].argsIn, typeof events[0].hashCode]).toEqual([[{ type: "Swift.Int", name: "value", value: "7" }], "string"]);
    });

    it("records the hashCode of an instance method's self, in x20", async () => {
      const [callBoxEcho] = (await resolve(swiftHook("enum", CATALOG, "callBoxEcho"))).hooks!;
      const call = new NativeFunction(callBoxEcho.address, "int64", []);

      const events = await eventsOf(swiftHook("class", "MastgBox", "echo"), () => call());

      expect([events[0].argsIn, events[0].returnValue]).toEqual([
        [{ type: "Swift.Int", value: CATALOG_INT_1 }],
        { type: "Swift.Int", value: CATALOG_INT_1 },
      ]);
      expect(events[0].methodType).toBe("instance");
      expect(typeof events[0].hashCode).toBe("string");
    });

    it("records a class method as static without hashCode, with a 64-bit Int as a decimal string", async () => {
      const events = await eventsOf(swiftHook("class", "MastgSwiftService", "version"), (address) => new NativeFunction(address, "int64", [])());

      expect(events[0].methodType).toBe("static");
      expect(events[0].hashCode).toBeUndefined();
      expect(events[0].returnValue).toEqual({ type: "Swift.Int", value: "2" });
    });

    it("lists the other hooks on the same method, and records nothing once they are unregistered", async () => {
      const events: SwiftHookEvent[] = [];
      const agent = { addEventToLog: (event: SwiftHookEvent) => events.push(event) } as unknown as AgentContext;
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
        const params = normalizeInputSwiftParams([{ type: "Int8", name: "value", settings: { argFilter: { min: 101 } } }], DEFAULT_DECODER_SETTINGS);

        const recorded = await recordCalls([swiftHook("struct", "MastgTest", "passInt8(_:)", { params })], "passInt8", (address) =>
          new NativeFunction(address, "int8", ["int8"])(127),
        );

        expect(recorded).toEqual({ hooks: 1, events: ["value=127 -> 127"], logged: [] });
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "builds no stack trace for a call that the argFilter drops",
      async () => {
        const build = fn(() => ({ javaStackTrace: [], nativeStackTrace: [] }));
        const manager = new SwiftHookManager({ build } as unknown as PlatformStackTrace, {} as AgentContext);
        const params = normalizeInputSwiftParams([{ type: "Int8", name: "value", settings: { argFilter: { equals: 1 } } }], DEFAULT_DECODER_SETTINGS);
        const hookSettings = { ...DEFAULT_HOOK_SETTINGS, nativeStackTrace: true };
        const declaration = swiftHook("struct", "MastgTest", "passInt8(_:)", { params, hookSettings });
        const [hook] = (await resultsOf(await manager.resolveHooks([declaration]))).flat() as SwiftHook[];
        expect(manager.registerHooks([hook])).toBe(1);
        try {
          await untilHooked(
            () => new NativeFunction(hook.address, "int8", ["int8"])(127),
            () => filteredCallCount(hook) > 0,
          );
          expect(build).not.toHaveBeenCalled();
        } finally {
          manager.unregisterHooks([hook]);
        }
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "records a call once per hook: by name, by a pattern with native stack traces, and with an argFilter",
      async () => {
        const params = normalizeInputSwiftParams([{ type: "Int64", name: "value", settings: { argFilter: { min: 101 } } }], DEFAULT_DECODER_SETTINGS);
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
    async function filteredEventsOfCaller(type: string, method: string, callerName: string): Promise<{ events: SwiftHookEvent[]; debug: string[] }> {
      const [caller] = (await resolve(swiftHook("enum", type, callerName))).hooks!;
      const hookSettings = { ...DEFAULT_HOOK_SETTINGS, callerFilter: { equals: Process.getModuleByAddress(caller.address).name } };
      const debugSpy = spyOn(logger, "debug");
      try {
        const events = await eventsOfCallers(swiftHook("enum", type, method, { hookSettings }), [callerName], type);
        return { events, debug: debugSpy.mock.calls.map(([message]) => String(message)) };
      } finally {
        debugSpy.mockRestore();
      }
    }

    it("checks the callerFilter on a struct in a d and an x register of a call from its module", async () => {
      const { events, debug } = await filteredEventsOfCaller(SWIFT_APIS, "passMixed", "callPassMixed");

      expect(debug).toContain(`Caller filter on ${SWIFT_APIS}.passMixed(_:): checked in JS, via Swift.Interceptor`);
      expect(valuesOf(events)).toEqual([[[{ ratio: 0.5, count: "8" }], { ratio: 0.5, count: "8" }]]);
    });

    it("checks the callerFilter on a struct passed by address and returned at the address x8 held", async () => {
      const value = Object.fromEntries(["a", "b", "c", "d", "e"].map((field, i) => [field, CATALOG_INTS[i]]));

      const { events, debug } = await filteredEventsOfCaller(CATALOG, "passFiveInts", "callFiveInts");

      expect(debug).toContain(`Caller filter on ${CATALOG}.passFiveInts(_:): checked in JS, via Swift.Interceptor`);
      expect(valuesOf(events)).toEqual([[[value], value]]);
    });

    async function calledFromItsModule(): Promise<{ equals: string }> {
      const [caller] = (await resolve(swiftHook("enum", CATALOG, "callFiveInts"))).hooks!;
      return { equals: Process.getModuleByAddress(caller.address).name };
    }

    async function recordWithFilters(declaration: SwiftHookDeclaration, callerFilters: (CallerFilter | null)[], call: () => void) {
      const recordedHooks: SwiftHook[] = [];
      const agent = { addEventToLog: (_event: SwiftHookEvent, hook: SwiftHook) => recordedHooks.push(hook) } as unknown as AgentContext;
      const manager = new SwiftHookManager(stackTrace, agent);
      const declarations = callerFilters.map((callerFilter) => ({ ...declaration, hookSettings: { ...DEFAULT_HOOK_SETTINGS, callerFilter } }));
      const hooks = (await resultsOf(await manager.resolveHooks(declarations))).map((resolved) => resolved![0]);
      const counts = () => hooks.map((hook) => [recordedHooks.filter((recorded) => recorded === hook).length, filteredCallCount(hook)]);
      expect(manager.registerHooks(hooks)).toBe(hooks.length);
      try {
        await untilHooked(call, () => counts().some(([recorded, filtered]) => recorded + filtered > 0));
        await sleepMilliseconds(100);
        const before = counts();
        call();
        await sleepMilliseconds(100);
        return counts().map(([recorded, filtered], i) => ({ recorded: recorded - before[i][0], filtered: filtered - before[i][1] }));
      } finally {
        manager.unregisterHooks(hooks);
      }
    }

    it("counts a call that all hooks drop, and one that only some of them drop, for each hook", async () => {
      const call = await appCaller("enum", CATALOG, "callFiveInts");
      const appModule = await calledFromItsModule();
      const declaration = swiftHook("enum", CATALOG, "passFiveInts");

      expect(await recordWithFilters(declaration, [{ not: appModule }], call)).toEqual([{ recorded: 0, filtered: 1 }]);
      expect(await recordWithFilters(declaration, [{ not: appModule }, { equals: "never" }], call)).toEqual([
        { recorded: 0, filtered: 1 },
        { recorded: 0, filtered: 1 },
      ]);
      expect(await recordWithFilters(declaration, [{ not: appModule }, appModule, null], call)).toEqual([
        { recorded: 0, filtered: 1 },
        { recorded: 1, filtered: 0 },
        { recorded: 1, filtered: 0 },
      ]);
    });

    it("drops a call of a throwing and of an async function", async () => {
      const appModule = await calledFromItsModule();
      for (const [method, caller] of [
        ["passAsync", "callAsync"],
        ["passThrowing", "callThrowingThrows"],
      ]) {
        const call = await appCaller("enum", CATALOG, caller);
        expect(await recordWithFilters(swiftHook("enum", CATALOG, method), [{ not: appModule }], call)).toEqual([{ recorded: 0, filtered: 1 }]);
      }
    });

    it("counts an init that __allocating_init delegates to as one call", async () => {
      const [boxFn] = (await resolve(swiftHook("struct", "MastgTest", "box"))).hooks!;
      const makeBox = new NativeFunction(boxFn.address, "pointer", []);
      const declaration = swiftHook("class", "MastgBox", "init(value:)");

      expect(await recordWithFilters(declaration, [await calledFromItsModule()], () => makeBox())).toEqual([{ recorded: 1, filtered: 0 }]);
    });
  });
});
