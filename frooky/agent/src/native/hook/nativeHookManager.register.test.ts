import type { AgentContext } from "../../shared/hook/agentContext";
import { DEFAULT_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../../shared/defaultValues";
import { normalizeInputParams, normalizeInputReturn } from "../../shared/inputParsing/inputDecodableTypes";
import type { InputParamSettings } from "../../shared/inputParsing/inputSettings";
import { enterHookCode, leaveHookCode } from "../../shared/hook/hookCodeGuard";
import { logger } from "../../shared/logger";
import type { PlatformStackTrace } from "../../shared/platformStackTrace";
import { addressHashCode } from "../../shared/utils";
import type { NativeHook } from "./nativeHook";
import type { NativeHookEvent } from "./nativeHookEvent";
import { NativeHookManager } from "./nativeHookManager";
import { describeWithCModule, LIBC, untilHooked } from "../../shared/testSupport";
import { stackTrace, frookyAgent, cm, resultsOf, nativeHook } from "./nativeHookTestSupport";

describe("NativeHookManager", () => {
  // installs a real Interceptor hook on libc's atoi() and calls it from the test; other threads of
  // the host process may call it too, so this only asserts on calls from before/after the detach
  describeWithCModule("registerHooks() / unregisterHooks()", () => {
    it("warns when a hook's function is already hooked under another name", async () => {
      const manager = new NativeHookManager(stackTrace, frookyAgent);
      const [hooks] = await resultsOf(await manager.resolveHooks([nativeHook(LIBC, "atoi")]));
      const sameName: NativeHook = { ...hooks![0] };
      const alias: NativeHook = { ...hooks![0], symbolName: "atoi_alias" };
      const warnSpy = spyOn(logger, "warn");
      try {
        manager.registerHooks([hooks![0], sameName]);
        expect(warnSpy).not.toHaveBeenCalled();

        manager.registerHooks([alias]);
        const messages = warnSpy.mock.calls.map((call) => String(call[0]));
        expect(messages).toEqual([
          `${LIBC}!atoi_alias is the same function as ${LIBC}!atoi (${alias.address}): each call is recorded once per hook.`,
        ]);
      } finally {
        warnSpy.mockRestore();
        manager.unregisterHooks([hooks![0], sameName, alias]);
      }
    });

    it("skips a hook whose length names no parameter, warns once and installs the others", async () => {
      const manager = new NativeHookManager(stackTrace, frookyAgent);
      const [[invalid], [valid]] = (await resultsOf(
        await manager.resolveHooks([
          { ...nativeHook(LIBC, "atoi"), params: normalizeInputParams([["void *", "str", { slice: { length: "nope" } }]]) },
          nativeHook(LIBC, "atol"),
        ]),
      )) as NativeHook[][];
      const warnSpy = spyOn(logger, "warn");
      try {
        expect(manager.registerHooks([invalid, valid])).toBe(1);
        expect(manager.registerHooks([invalid, valid])).toBe(1);
        expect(warnSpy.mock.calls.map(([message]) => message)).toEqual([
          `Failed to hook ${LIBC}!atoi: Error: 'slice.length: nope' of param 'str' names no parameter of the hook`,
        ]);
        expect(manager.describeInstalledHook(invalid)).toBeUndefined();
        expect(manager.describeInstalledHook(valid)).toBe(`${LIBC}!atol`);
      } finally {
        warnSpy.mockRestore();
        manager.unregisterHooks([invalid, valid]);
      }
    });

    it("lists the other hooks installed on the same function", async () => {
      const manager = new NativeHookManager(stackTrace, frookyAgent);
      const [[first], [second], [other]] = (await resultsOf(
        await manager.resolveHooks([nativeHook(LIBC, "atoi"), nativeHook(LIBC, "atoi"), nativeHook(LIBC, "atol")]),
      )) as NativeHook[][];
      try {
        manager.registerHooks([first, second, other]);

        expect(manager.otherHooksOnSameFunction(first)).toEqual([second]);
        expect(manager.otherHooksOnSameFunction(other)).toEqual([]);
        expect(manager.describeInstalledHook(second)).toBe(`${LIBC}!atoi`);
      } finally {
        manager.unregisterHooks([first, second, other]);
      }
      expect(manager.otherHooksOnSameFunction(first)).toEqual([]);
      expect(manager.describeInstalledHook(first)).toBeUndefined();
    });

    it("detaches the Interceptor listener", async () => {
      const agent = { addEventToLog: fn() } as unknown as AgentContext;
      const manager = new NativeHookManager(stackTrace, agent);
      const [hooks] = await resultsOf(await manager.resolveHooks([nativeHook(LIBC, "atoi")]));
      const atoi = new NativeFunction(hooks![0].address, "int", ["pointer"]);
      const input = Memory.allocUtf8String("42");

      expect(manager.registerHooks(hooks!)).toBe(1);
      expect(manager.describeInstalledHook(hooks![0])).toBe(`${LIBC}!atoi`);
      await untilHooked(
        () => atoi(input),
        () => (agent.addEventToLog as unknown as Mock).mock.calls.length > 0,
      );
      expect(atoi(input)).toBe(42);
      expect((agent.addEventToLog as unknown as Mock).mock.calls.length).toBeGreaterThan(0);

      manager.unregisterHooks(hooks!);
      expect(manager.describeInstalledHook(hooks![0])).toBeUndefined();
      (agent.addEventToLog as unknown as Mock).mockClear();
      expect(atoi(input)).toBe(42);
      expect(agent.addEventToLog as unknown as Mock).toHaveBeenCalledTimes(0);
    });

    it("doesn't record the calls that hook code makes, also the code of a Java hook", async () => {
      const events: NativeHookEvent[] = [];
      const agent = { addEventToLog: (event: NativeHookEvent) => events.push(event) } as unknown as AgentContext;
      const addOne = new NativeFunction(cm.add_one, "int", ["int"]);
      // stands in for a decoder or a stack trace that calls the hooked function
      const reentrantStackTrace: PlatformStackTrace = {
        build: () => ({ javaStackTrace: [`inner ${addOne(100)}`], nativeStackTrace: [] }),
      };
      const manager = new NativeHookManager(reentrantStackTrace, agent);
      const params = normalizeInputParams([["int", "n"]], DEFAULT_DECODER_SETTINGS);
      const [hooks] = await resultsOf(
        await manager.resolveHooks([nativeHook(LIBC, "atoi", { params, hookSettings: { ...DEFAULT_HOOK_SETTINGS, javaStackTrace: true } })]),
      );
      const hook: NativeHook = { ...hooks![0], symbolName: "add_one", address: cm.add_one };

      manager.registerHooks([hook]);
      try {
        await untilHooked(
          () => addOne(0),
          () => events.length > 0,
        );
        events.length = 0;
        expect(addOne(1)).toBe(2);
        const tid = enterHookCode();
        try {
          expect(addOne(2)).toBe(3);
        } finally {
          leaveHookCode(tid!);
        }
      } finally {
        manager.unregisterHooks([hook]);
      }

      expect(events.map((event) => [event.argsIn![0].value, event.stackTrace!.javaStackTrace[0]])).toEqual([[1, "inner 101"]]);
    });

    describe("several hooks on the same function", () => {
      // each hook names its param differently, so an event tells which hook recorded it
      async function setup(...paramNames: (string | [string, InputParamSettings])[]) {
        const events: NativeHookEvent[] = [];
        const agent = { addEventToLog: (event: NativeHookEvent) => events.push(event) } as unknown as AgentContext;
        const manager = new NativeHookManager(stackTrace, agent);
        const returns = normalizeInputReturn("int", DEFAULT_DECODER_SETTINGS);
        const resolved = await resultsOf(
          await manager.resolveHooks(
            paramNames.map((param) => {
              const [name, settings] = typeof param === "string" ? [param, {}] : param;
              const params = normalizeInputParams([["int", name, settings]], DEFAULT_DECODER_SETTINGS);
              return nativeHook(LIBC, "atoi", { params, returns });
            }),
          ),
        );
        const hooks: NativeHook[] = resolved.map((hooks) => ({ ...hooks![0], symbolName: "add_one", address: cm.add_one }));
        const addOne = new NativeFunction(cm.add_one, "int", ["int"]);
        const recordedBy = () => events.map((event) => event.argsIn![0].name!).sort();
        return { manager, hooks, events, addOne, recordedBy };
      }

      it("records one event per hook for each call", async () => {
        const { manager, hooks, events, addOne, recordedBy } = await setup("first", "second");

        expect(manager.registerHooks(hooks)).toBe(2);
        try {
          await untilHooked(
            () => addOne(0),
            () => new Set(recordedBy()).size === 2,
          );
          events.length = 0;
          expect(addOne(41)).toBe(42);
        } finally {
          manager.unregisterHooks(hooks);
        }

        expect(recordedBy()).toEqual(["first", "second"]);
        expect(events.map((event) => [event.argsIn![0].value, event.returnValue!.value])).toEqual([
          [41, 42],
          [41, 42],
        ]);
      });

      it("serializes the fields of an event in a fixed order", async () => {
        const { manager, hooks, events, addOne } = await setup("first");

        expect(manager.registerHooks(hooks)).toBe(1);
        try {
          await untilHooked(
            () => addOne(0),
            () => events.length > 0,
          );
        } finally {
          manager.unregisterHooks(hooks);
        }

        const order = [
          "id",
          "timestamp",
          "type",
          "kind",
          "hookFiles",
          "module",
          "symbol",
          "offset",
          "address",
          "hashCode",
          "argsIn",
          "argsOut",
          "returnValue",
          "stackTrace",
        ];
        const keys = Object.keys(JSON.parse(JSON.stringify(events[0])));
        expect(keys).toEqual(order.filter((key) => keys.includes(key)));
        expect(keys).toContain("returnValue");
      });

      it("keeps recording with the remaining hook when one of them is unregistered", async () => {
        const { manager, hooks, events, addOne, recordedBy } = await setup("first", "second");
        const [first, second] = hooks;

        manager.registerHooks([first]);
        manager.registerHooks([second]);
        try {
          await untilHooked(
            () => addOne(0),
            () => new Set(recordedBy()).size === 2,
          );
          manager.unregisterHooks([first]);
          events.length = 0;
          addOne(1);
        } finally {
          manager.unregisterHooks([first, second]);
        }

        expect(recordedBy()).toEqual(["second"]);
        expect(manager.describeInstalledHook(first)).toBeUndefined();
      });

      for (const [removed, remaining] of [
        ["A", ["B", "C"]],
        ["B", ["A", "C"]],
        ["C", ["A", "B"]],
      ] as const) {
        it(`keeps recording with the other hooks when hook ${removed} of A, B and C is unregistered`, async () => {
          const { manager, hooks, events, addOne, recordedBy } = await setup("A", "B", "C");
          const byName = { A: hooks[0], B: hooks[1], C: hooks[2] };

          manager.registerHooks(hooks);
          try {
            await untilHooked(
              () => addOne(0),
              () => new Set(recordedBy()).size === 3,
            );
            manager.unregisterHooks([byName[removed]]);
            events.length = 0;
            expect(addOne(1)).toBe(2);
          } finally {
            manager.unregisterHooks(hooks);
          }

          expect(recordedBy()).toEqual([...remaining]);
          expect(manager.describeInstalledHook(byName[removed])).toBeUndefined();
        });
      }

      it("hooks the function again after every hook was unregistered", async () => {
        const { manager, hooks, events, addOne, recordedBy } = await setup("first", "second");
        const [first, second] = hooks;
        manager.registerHooks([first]);
        manager.unregisterHooks([first]);

        manager.registerHooks([second]);
        try {
          await untilHooked(
            () => addOne(0),
            () => events.length > 0,
          );
          events.length = 0;
          addOne(1);
        } finally {
          manager.unregisterHooks([second]);
        }

        expect(recordedBy()).toEqual(["second"]);
      });

      it("records nothing once every hook is unregistered", async () => {
        const { manager, hooks, events, addOne, recordedBy } = await setup("first", "second");

        manager.registerHooks(hooks);
        await untilHooked(
          () => addOne(0),
          () => new Set(recordedBy()).size === 2,
        );
        manager.unregisterHooks(hooks);
        events.length = 0;
        expect(addOne(1)).toBe(2);

        expect(events).toHaveLength(0);
      });

      it("records the same address and hashCode, the function's, from every hook", async () => {
        const events: NativeHookEvent[] = [];
        const agent = { addEventToLog: (event: NativeHookEvent) => events.push(event) } as unknown as AgentContext;
        const manager = new NativeHookManager(stackTrace, agent);
        const resolved = await resultsOf(await manager.resolveHooks([nativeHook(LIBC, "atoi"), nativeHook(LIBC, "atoi")]));
        const [first, second]: NativeHook[] = resolved.map((hooks) => ({
          ...hooks![0],
          symbolName: "add_one",
          address: cm.add_one,
        }));
        const addOne = new NativeFunction(cm.add_one, "int", ["int"]);

        manager.registerHooks([first, second]);
        try {
          await untilHooked(
            () => addOne(0),
            () => events.length >= 2,
          );
          events.length = 0;
          addOne(1);
        } finally {
          manager.unregisterHooks([first, second]);
        }

        expect(events.map((event) => event.address)).toEqual([cm.add_one.toString(), cm.add_one.toString()]);
        expect(events.map((event) => event.hashCode)).toEqual([addressHashCode(cm.add_one), addressHashCode(cm.add_one)]);
      });

      it("records with the other hooks when one hook's filter does not match", async () => {
        const { manager, hooks, events, addOne, recordedBy } = await setup(["filtered", { argFilter: { equals: 0 } }], "unfiltered");

        manager.registerHooks(hooks);
        try {
          await untilHooked(
            () => addOne(0),
            () => new Set(recordedBy()).size === 2,
          );
          events.length = 0;
          addOne(1);
        } finally {
          manager.unregisterHooks(hooks);
        }

        expect(recordedBy()).toEqual(["unfiltered"]);
      });
    });
  });
});
