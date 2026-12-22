import type { AgentContext } from "../../../shared/hook/agentContext";
import { DEFAULT_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../../../shared/defaultValues";
import type { SwiftHookDeclaration } from "../../../shared/hook/hookDeclaration";
import { normalizeInputSwiftParams } from "../../../shared/inputParsing/inputSwiftHookCollection";
import type { CallerFilter } from "../../../shared/frookySettings";
import { filteredCallCount } from "../../../shared/hook/hook";
import { logger } from "../../../shared/logger";
import type { PlatformStackTrace } from "../../../shared/platformStackTrace";
import { untilHooked, waitUntil } from "../../../shared/testSupport";
import { addressHashCode, sleepMilliseconds } from "../../../shared/utils";
import type { SwiftHook } from "./swiftHook";
import type { SwiftHookEvent } from "./swiftHookEvent";
import { SwiftHookManager } from "./swiftHookManager";
import {
  STRUCT,
  CATALOG,
  CATALOG_INT_1,
  CATALOG_INTS,
  SWIFT_APIS,
  stackTrace,
  swiftHook,
  resultsOf,
  resolve,
  eventsOf,
  appCaller,
  eventsOfCallers,
  valuesOf,
  RECORD_TEST_TIMEOUT_MS,
  recordCalls,
} from "./swiftHookTestSupport";

describe("SwiftHookManager", () => {
  describe("events", () => {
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

    it("gives a class instance decoded with `decoder: hashCode` the hash of its address, as the events about it have", async () => {
      const boxes: NativePointer[] = [];
      const returns = { ...DEFAULT_DECODER_SETTINGS, decoder: "hashCode" as const };

      const events = await eventsOf(swiftHook("struct", "MastgTest", "box", { returns }), (address) => {
        boxes.push(new NativeFunction(address, "pointer", [])());
      });

      const { hashCode, ...identified } = events[0].returnValue!;
      expect(identified).toEqual({ type: "MASTestApp.MastgBox", value: "MASTestApp.MastgBox" });
      expect(boxes.map(addressHashCode)).toContain(String(hashCode));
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

    // `startsTask`: the call returns before the function has run, as callAsync does.
    async function recordWithFilters(
      declaration: SwiftHookDeclaration,
      callerFilters: (CallerFilter | null)[],
      call: () => void,
      startsTask = false,
    ) {
      const recordedHooks: SwiftHook[] = [];
      const agent = { addEventToLog: (_event: SwiftHookEvent, hook: SwiftHook) => recordedHooks.push(hook) } as unknown as AgentContext;
      const manager = new SwiftHookManager(stackTrace, agent);
      const declarations = callerFilters.map((callerFilter) => ({ ...declaration, hookSettings: { ...DEFAULT_HOOK_SETTINGS, callerFilter } }));
      const hooks = (await resultsOf(await manager.resolveHooks(declarations))).map((resolved) => resolved![0]);
      const counts = () => hooks.map((hook) => [recordedHooks.filter((recorded) => recorded === hook).length, filteredCallCount(hook)]);
      expect(manager.registerHooks(hooks)).toBe(hooks.length);
      try {
        await untilHooked(call, () => counts().some(([recorded, filtered]) => recorded + filtered > 0));
        // The tasks of earlier calls may still start their function, and no condition tells when the last one has.
        if (startsTask) await sleepMilliseconds(100);
        const before = counts();
        call();
        const counted = () => counts().map(([recorded, filtered], i) => ({ recorded: recorded - before[i][0], filtered: filtered - before[i][1] }));
        await waitUntil(() => counted().every(({ recorded, filtered }) => recorded + filtered > 0), "every hook to count the call");
        return counted();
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
        const counted = await recordWithFilters(swiftHook("enum", CATALOG, method), [{ not: appModule }], call, caller === "callAsync");
        expect(counted).toEqual([{ recorded: 0, filtered: 1 }]);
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
