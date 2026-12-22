import type { AgentContext } from "../../../shared/hook/agentContext";
import { logger } from "../../../shared/logger";
import { canCompileCModule, untilHooked } from "../../../shared/testSupport";
import type { SwiftHookEvent } from "./swiftHookEvent";
import { SwiftHookManager } from "./swiftHookManager";
import {
  CATALOG,
  CATALOG_INT_1,
  CATALOG_INTS,
  stackTrace,
  swiftHook,
  resolve,
  eventsOf,
  appCaller,
  eventsOfCallers,
  valuesOf,
} from "./swiftHookTestSupport";

describe("SwiftHookManager", () => {
  describe("events", () => {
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
  });
});
