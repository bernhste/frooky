import type { AgentContext } from "../../shared/hook/agentContext";
import { DEFAULT_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../../shared/defaultValues";
import { normalizeInputParams, normalizeInputReturn } from "../../shared/inputParsing/inputDecodableTypes";
import { filteredCallCount } from "../../shared/hook/hook";
import { logger } from "../../shared/logger";
import type { PlatformStackTrace } from "../../shared/platformStackTrace";
import type { NativeHook } from "./nativeHook";
import type { NativeHookEvent } from "./nativeHookEvent";
import { NativeHookManager } from "./nativeHookManager";
import { describeWithCModule, LIBC, moduleDefining, untilHooked } from "../../shared/testSupport";
import { stackTrace, cm, cmCompare, sortTwo, resultsOf, nativeHook } from "./nativeHookTestSupport";

describe("NativeHookManager", () => {
  // installs a real Interceptor hook on libc's atoi() and calls it from the test; other threads of
  // the host process may call it too, so this only asserts on calls from before/after the detach
  describeWithCModule("registerHooks() / unregisterHooks()", () => {
    it("drops a call from a module the callerFilter doesn't match, before decoding or building a stack trace", async () => {
      const events: NativeHookEvent[] = [];
      const agent = { addEventToLog: (event: NativeHookEvent) => events.push(event) } as unknown as AgentContext;
      let builds = 0;
      const countingStackTrace: PlatformStackTrace = {
        build: () => {
          builds++;
          return { javaStackTrace: [], nativeStackTrace: [] };
        },
      };
      const manager = new NativeHookManager(countingStackTrace, agent);
      const params = normalizeInputParams([["int", "n"]], DEFAULT_DECODER_SETTINGS);
      const hookSettings = { ...DEFAULT_HOOK_SETTINGS, nativeStackTrace: true, callerFilter: { equals: "never.so" } };
      const [hooks] = await resultsOf(await manager.resolveHooks([nativeHook(LIBC, "atoi", { params, hookSettings })]));
      const hook: NativeHook = { ...hooks![0], symbolName: "add_one", address: cm.add_one };
      // a hook without filter on the same function tells when the listener is committed
      const probe: NativeHook = { ...hooks![0], hookSettings: DEFAULT_HOOK_SETTINGS, symbolName: "add_one_probe", address: cm.add_one };

      manager.registerHooks([hook, probe]);
      try {
        const addOne = new NativeFunction(cm.add_one, "int", ["int"]);
        await untilHooked(
          () => addOne(1),
          () => events.length > 0,
        );
      } finally {
        manager.unregisterHooks([hook, probe]);
      }

      expect(events.length).toBeGreaterThan(0);
      for (const event of events) expect(event.symbol).toBe("add_one_probe");
      expect(builds).toBe(0);
    });

    it("drops a call whose argument doesn't match the argFilter before building a stack trace", async () => {
      const events: NativeHookEvent[] = [];
      const agent = { addEventToLog: (event: NativeHookEvent) => events.push(event) } as unknown as AgentContext;
      let builds = 0;
      const countingStackTrace: PlatformStackTrace = {
        build: () => {
          builds++;
          return { javaStackTrace: [], nativeStackTrace: ["0x1"] };
        },
      };
      const manager = new NativeHookManager(countingStackTrace, agent);
      const params = normalizeInputParams([["int", "n", { argFilter: { equals: 42 } }]], DEFAULT_DECODER_SETTINGS);
      const hookSettings = { ...DEFAULT_HOOK_SETTINGS, nativeStackTrace: true };
      const [hooks] = await resultsOf(await manager.resolveHooks([nativeHook(LIBC, "atoi", { params, hookSettings })]));
      const hook: NativeHook = { ...hooks![0], symbolName: "add_one", address: cm.add_one };

      manager.registerHooks([hook]);
      try {
        const addOne = new NativeFunction(cm.add_one, "int", ["int"]);
        await untilHooked(
          () => {
            addOne(7);
            addOne(42);
          },
          () => events.length > 0,
        );
      } finally {
        manager.unregisterHooks([hook]);
      }

      expect(builds).toBe(events.length);
      for (const event of events) {
        expect(event.argsIn).toEqual([{ type: "int", name: "n", value: 42 }]);
        expect(event.stackTrace?.nativeStackTrace).toEqual(["0x1"]);
      }
    });

    it("checks the callerFilter in native code and decodes the calls from matching modules", async () => {
      const events: NativeHookEvent[] = [];
      const agent = { addEventToLog: (event: NativeHookEvent) => events.push(event) } as unknown as AgentContext;
      const manager = new NativeHookManager(stackTrace, agent);
      const params = normalizeInputParams(
        [
          ["const int *", "a"],
          ["const int *", "b"],
        ],
        DEFAULT_DECODER_SETTINGS,
      );
      const returns = normalizeInputReturn(["int", { errno: true }], DEFAULT_DECODER_SETTINGS);
      const hookSettings = { ...DEFAULT_HOOK_SETTINGS, callerFilter: { equals: LIBC } };
      const [hooks] = await resultsOf(await manager.resolveHooks([nativeHook(LIBC, "atoi", { params, returns, hookSettings })]));
      const hook: NativeHook = { ...hooks![0], symbolName: "compare_ints", address: cmCompare.compare_ints };
      const debugSpy = spyOn(logger, "debug");

      manager.registerHooks([hook]);
      try {
        await untilHooked(
          () => sortTwo(1, 2),
          () => events.length > 0,
        );
        events.length = 0;
        const compareInts = new NativeFunction(cmCompare.compare_ints, "int", ["pointer", "pointer"]);
        const filteredBefore = filteredCallCount(hook);
        compareInts(Memory.alloc(8), Memory.alloc(8));
        compareInts(Memory.alloc(8), Memory.alloc(8));
        sortTwo(1, 2);

        expect(debugSpy.mock.calls.map((call) => String(call[0]))).toContain(`Caller filter on ${LIBC}!compare_ints: checked in native code`);
        expect(filteredCallCount(hook) - filteredBefore).toBe(2);
        expect(events).toHaveLength(1);
        expect(events[0].argsIn!).toHaveLength(2);
        expect(events[0].returnValue).toEqual({
          type: "int",
          value: -1,
          errno: { number: 2, name: "ENOENT", message: "No such file or directory" },
        });
      } finally {
        debugSpy.mockRestore();
        manager.unregisterHooks([hook]);
      }
    });

    it("decodes float arguments and return values when callerFilter is active", async () => {
      const events: NativeHookEvent[] = [];
      const agent = { addEventToLog: (event: NativeHookEvent) => events.push(event) } as unknown as AgentContext;
      const manager = new NativeHookManager(stackTrace, agent);
      const libm = moduleDefining("exp");
      // cexp(1 + 1i) must call exp(1) and then multiply by cos(1) + i*sin(1), so exp(1) is never inlined or tail-called.
      const cexp = new NativeFunction(libm.getExportByName("cexp"), ["double", "double"], ["double", "double"]);
      const exp = new NativeFunction(libm.getExportByName("exp"), "double", ["double"]);
      const params = normalizeInputParams([["double", "x"]], DEFAULT_DECODER_SETTINGS);
      const returns = normalizeInputReturn("double", DEFAULT_DECODER_SETTINGS);
      const hookSettings = { ...DEFAULT_HOOK_SETTINGS, callerFilter: { equals: libm.name } };
      const [hooks] = await resultsOf(await manager.resolveHooks([nativeHook(libm.name, "exp", { params, returns, hookSettings })]));
      const hook = hooks![0];
      const debugSpy = spyOn(logger, "debug");

      manager.registerHooks([hook]);
      try {
        await untilHooked(
          () => cexp(1, 1),
          () => events.length > 0,
        );
        events.length = 0;
        const filteredBefore = filteredCallCount(hook);
        const expectedExp1 = exp(1);
        cexp(1, 1);

        const expectedMode =
          Process.arch === "arm64"
            ? `Caller filter on ${libm.name}!exp: checked in native code`
            : `Caller filter on ${libm.name}!exp: checked in JS, as a hook reads CPU registers, and the native caller filter passes them on only on arm64, not on ${Process.arch}`;
        expect(debugSpy.mock.calls.map((call) => String(call[0]))).toContain(expectedMode);
        expect(filteredCallCount(hook) - filteredBefore).toBeGreaterThanOrEqual(1);
        expect(events.map((event) => [event.argsIn!.map((arg) => arg.value), event.returnValue!.value])).toContainEqual([[1], expectedExp1]);
      } finally {
        debugSpy.mockRestore();
        manager.unregisterHooks([hook]);
      }
    });

    it("switches to the JS listener while a hook on the same function needs native stack traces, and back", async () => {
      const events: NativeHookEvent[] = [];
      const agent = { addEventToLog: (event: NativeHookEvent) => events.push(event) } as unknown as AgentContext;
      const manager = new NativeHookManager(stackTrace, agent);
      const hookSettings = { ...DEFAULT_HOOK_SETTINGS, callerFilter: { equals: LIBC } };
      const [hooks] = await resultsOf(await manager.resolveHooks([nativeHook(LIBC, "atoi", { hookSettings })]));
      const hook: NativeHook = { ...hooks![0], symbolName: "compare_ints", address: cmCompare.compare_ints };
      const tracing: NativeHook = {
        ...hook,
        symbolName: "compare_ints_traced",
        hookSettings: { ...hookSettings, nativeStackTrace: true },
      };
      const debugSpy = spyOn(logger, "debug");
      const debugMessages = () => debugSpy.mock.calls.map((call) => String(call[0]));

      manager.registerHooks([hook]);
      try {
        manager.registerHooks([tracing]);
        expect(debugMessages()).toContain(`Caller filter on ${LIBC}!compare_ints_traced: checked in JS, as a hook records native stack traces`);
        await untilHooked(
          () => sortTwo(1, 2),
          () => events.some((event) => event.symbol === "compare_ints_traced"),
        );
        expect(events.map((event) => event.symbol)).toContain("compare_ints");

        manager.unregisterHooks([tracing]);
        expect(debugMessages()[debugMessages().length - 1]).toBe(`Caller filter on ${LIBC}!compare_ints: checked in native code`);
        events.length = 0;
        await untilHooked(
          () => sortTwo(1, 2),
          () => events.length > 0,
        );
        for (const event of events) expect(event.symbol).toBe("compare_ints");
      } finally {
        debugSpy.mockRestore();
        manager.unregisterHooks([hook, tracing]);
      }
    });

    it("keeps the arguments and stack trace of each call apart when calls overlap", async () => {
      // countdown(3) recurses down to countdown(0), so every onEnter runs before the first onLeave
      const events: NativeHookEvent[] = [];
      const agent = { addEventToLog: (event: NativeHookEvent) => events.push(event) } as unknown as AgentContext;
      let enterCount = 0;
      const countingStackTrace: PlatformStackTrace = { build: () => ({ javaStackTrace: [`enter ${enterCount++}`], nativeStackTrace: [] }) };
      const manager = new NativeHookManager(countingStackTrace, agent);
      const params = normalizeInputParams([["int", "n"]], DEFAULT_DECODER_SETTINGS);
      const returns = normalizeInputReturn("int", DEFAULT_DECODER_SETTINGS);
      const [hooks] = await resultsOf(
        await manager.resolveHooks([nativeHook(LIBC, "atoi", { params, returns, hookSettings: { ...DEFAULT_HOOK_SETTINGS, javaStackTrace: true } })]),
      );
      const hook: NativeHook = { ...hooks![0], symbolName: "countdown", address: cm.countdown };

      manager.registerHooks([hook]);
      await untilHooked(
        () => new NativeFunction(cm.countdown, "int", ["int"])(0),
        () => events.length > 0,
      );
      events.length = 0;
      enterCount = 0;
      try {
        expect(new NativeFunction(cm.countdown, "int", ["int"])(3)).toBe(3);
      } finally {
        manager.unregisterHooks([hook]);
      }

      // events are added on leave, innermost call first; countdown(n) was entered as call number 3 - n
      expect(events.map((event) => [event.argsIn![0].value, event.returnValue!.value, event.stackTrace!.javaStackTrace[0]])).toEqual([
        [0, 0, "enter 3"],
        [1, 1, "enter 2"],
        [2, 2, "enter 1"],
        [3, 3, "enter 0"],
      ]);
    });
  });
});
