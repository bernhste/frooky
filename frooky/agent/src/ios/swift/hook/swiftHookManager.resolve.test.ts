import Swift from "frida-swift-bridge";
import type { AgentContext } from "../../../shared/hook/agentContext";
import { DEFAULT_DECODER_SETTINGS } from "../../../shared/defaultValues";
import { isWaiting } from "../../../shared/hook/hookManager";
import { normalizeInputSwiftParams } from "../../../shared/inputParsing/inputSwiftHookCollection";
import { logger } from "../../../shared/logger";
import { unloadedSwiftFramework, within } from "../../testModules";
import { typeNameSuffixes } from "../swiftRuntimeTypes";
import type { SwiftHook } from "./swiftHook";
import { describeSwiftHook } from "./swiftHook";
import { SwiftHookManager } from "./swiftHookManager";
import { TARGET_APP, SERVICE, STRUCT, ENUM, CHECKSUM, stackTrace, swiftHook, resultsOf, resolve, targetsOf } from "./swiftHookTestSupport";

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
        [...(hooks ?? [])]
          .sort((a, b) => a.methodSymbol.localeCompare(b.methodSymbol))
          .map((hook) => [hook.methodSymbol, hook.params.map((param) => [param.type, param.name])]);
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
});
