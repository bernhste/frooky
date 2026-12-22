import Java from "frida-java-bridge";
import type { FrookyAgent } from "../../FrookyAgent";
import { DEFAULT_HOOK_SETTINGS } from "../../shared/defaultValues";
import type { JavaHookDeclaration } from "../../shared/hook/hookDeclaration";
import { normalizeInputParams } from "../../shared/inputParsing/inputDecodableTypes";
import type { HookSettings } from "../../shared/frookySettings";
import { logger } from "../../shared/logger";
import type { PlatformStackTrace } from "../../shared/platformStackTrace";
import { FilterMismatchError, formatHashCode } from "../../shared/utils";
import { filteredCallCount } from "../../shared/hook/hook";
import type { JavaHook } from "./javaHook";
import type { JavaHookEvent } from "./javaHookEvent";
import { createTestHookManager } from "./testHookManager";
import { stackTrace, resultsOf, identityHashCode, javaHook } from "./javaHookTestSupport";

describe("JavaHookManager", () => {
  // These hook java.lang.Integer.reverse(int), which only the test calls, and revert their hooks.
  describe("registerHooks() / unregisterHooks()", () => {
    // the stack trace limit tells apart which hooks ran; a hook with a callerFilter never matches
    function setup() {
      const calledLimits: number[] = [];
      const recordingStackTrace: PlatformStackTrace = {
        build: (settings: HookSettings) => {
          if (settings.callerFilter) throw new FilterMismatchError();
          calledLimits.push(settings.maxStackFrames);
          return { javaStackTrace: [], nativeStackTrace: [] };
        },
      };
      const agent = { addEventToLog: fn() } as unknown as FrookyAgent;
      const manager = createTestHookManager(recordingStackTrace, agent);
      const declare = (maxStackFrames: number, hookSettings: Partial<HookSettings> = {}): JavaHookDeclaration => ({
        ...javaHook("java.lang.Integer", "reverse"),
        hookSettings: { ...DEFAULT_HOOK_SETTINGS, maxStackFrames, ...hookSettings },
      });
      const resolve = async (maxStackFrames: number, hookSettings: Partial<HookSettings> = {}) => {
        const [hooks] = await resultsOf(await manager.resolveHooks([declare(maxStackFrames, hookSettings)]));
        return hooks as JavaHook[];
      };
      const reverse = (value: number): number => Java.use("java.lang.Integer").reverse(value);
      const addEventToLog = agent.addEventToLog as unknown as Mock;
      return { manager, declare, resolve, reverse, calledLimits, addEventToLog };
    }

    it("reverts the method to its original implementation", async () => {
      const { manager, resolve, reverse, calledLimits } = setup();
      const hooks = await resolve(1);

      expect(manager.registerHooks(hooks)).toBe(1);
      expect(reverse(1)).toBe(-2147483648);
      expect(calledLimits).toEqual([1]);

      manager.unregisterHooks(hooks);
      expect(hooks[0].method.implementation).toBeNull();
      expect(reverse(1)).toBe(-2147483648);
      expect(calledLimits).toEqual([1]);
    });

    it("skips a hook with a slice of a value without parts, warns once and installs the others", async () => {
      const { manager, declare, resolve, reverse, calledLimits } = setup();
      const [invalid] = await resultsOf(
        await manager.resolveHooks([{ ...declare(1), params: normalizeInputParams([["int", "value", { slice: { length: 2 } }]]) }]),
      );
      const hooks = [...(invalid as JavaHook[]), ...(await resolve(2))];
      const warnSpy = spyOn(logger, "warn");
      try {
        expect(manager.registerHooks(hooks)).toBe(1);
        expect(manager.registerHooks(hooks)).toBe(1);
        expect(warnSpy.mock.calls.map(([message]) => message)).toEqual([
          "Failed to hook java.lang.Integer.reverse: Error: 'slice' doesn't work on int 'value', only on arrays, buffers and pointers. To shorten the output, use 'maxLength' or 'maxItems'",
        ]);
        reverse(1);
        expect(calledLimits).toEqual([2]);
      } finally {
        warnSpy.mockRestore();
        manager.unregisterHooks(hooks);
        await manager.prepareDetach();
      }
    });

    it("drops and counts the calls whose argument doesn't match the argFilter, and records the others", async () => {
      const { manager, declare, reverse, addEventToLog } = setup();
      const [hooks] = await resultsOf(
        await manager.resolveHooks([{ ...declare(0), params: normalizeInputParams([["int", "value", { argFilter: { equals: 7 } }]]) }]),
      );
      const [hook] = hooks as JavaHook[];
      manager.registerHooks([hook]);
      try {
        expect(reverse(1)).toBe(-2147483648);
        expect(reverse(2)).toBe(1073741824);
        expect(addEventToLog).not.toHaveBeenCalled();
        expect(filteredCallCount(hook)).toBe(2);

        expect(reverse(7)).toBe(-536870912);
        expect(addEventToLog).toHaveBeenCalledTimes(1);
        expect(filteredCallCount(hook)).toBe(2);
      } finally {
        manager.unregisterHooks([hook]);
        await manager.prepareDetach();
      }
    });

    it("builds no stack trace and checks no callerFilter for a call that the argFilter drops", async () => {
      const built: HookSettings[] = [];
      const recordingStackTrace: PlatformStackTrace = {
        build(settings) {
          built.push(settings);
          throw new FilterMismatchError();
        },
      };
      const manager = createTestHookManager(recordingStackTrace, { addEventToLog: fn() } as unknown as FrookyAgent);
      const declaration: JavaHookDeclaration = {
        ...javaHook("java.lang.Integer", "reverse"),
        hookSettings: { ...DEFAULT_HOOK_SETTINGS, callerFilter: { startsWith: "com.example." } },
        params: normalizeInputParams([["int", "value", { argFilter: { equals: 7 } }]]),
      };
      const [hooks] = (await resultsOf(await manager.resolveHooks([declaration]))) as JavaHook[][];
      manager.registerHooks(hooks);
      try {
        Java.use("java.lang.Integer").reverse(1);
        expect(built).toHaveLength(0);
        expect(filteredCallCount(hooks[0])).toBe(1);

        Java.use("java.lang.Integer").reverse(7);
        expect(built).toHaveLength(1);
        expect(filteredCallCount(hooks[0])).toBe(2);
      } finally {
        manager.unregisterHooks(hooks);
        await manager.prepareDetach();
      }
    });

    it("keeps an overload that fails to unhook registered, so the hooks registered on it later record its calls", async () => {
      const { manager, resolve, reverse, calledLimits } = setup();
      const hooks = await resolve(1);
      manager.registerHooks(hooks);
      const retired = (manager as unknown as { retiredReplacements: { revert: () => void } }).retiredReplacements;
      const revert = spyOn(retired, "revert").mockImplementation(() => {
        throw new Error("cannot revert");
      });
      const warnSpy = spyOn(logger, "warn");
      try {
        manager.unregisterHooks(hooks);
        revert.mockRestore();
        expect(hooks[0].method.implementation).not.toBeNull();

        const again = await resolve(2);
        expect(manager.registerHooks(again)).toBe(1);
        expect(reverse(1)).toBe(-2147483648);
        expect(calledLimits).toEqual([2]);
        // no warning that the method is already hooked by someone else
        expect(warnSpy.mock.calls.map((call) => String(call[0]))).toEqual(["Failed to unhook java.lang.Integer.reverse: Error: cannot revert"]);

        manager.unregisterHooks(again);
        expect(again[0].method.implementation).toBeNull();
      } finally {
        revert.mockRestore();
        warnSpy.mockRestore();
        await manager.prepareDetach();
      }
    });

    describe("several hooks on the same overload", () => {
      it("records one event per hook for each call, in registration order", async () => {
        const { manager, resolve, reverse, calledLimits, addEventToLog } = setup();
        // resolved separately, as two configs would, so each holds its own Method wrapper
        const first = await resolve(1);
        const second = await resolve(2);

        try {
          expect(manager.registerHooks(first)).toBe(1);
          expect(manager.registerHooks(second)).toBe(1);
          expect(reverse(1)).toBe(-2147483648);
        } finally {
          manager.unregisterHooks(first);
          manager.unregisterHooks(second);
        }

        expect(calledLimits).toEqual([1, 2]);
        expect(addEventToLog).toHaveBeenCalledTimes(2);
      });

      it("hooks the same overload twice when one resolveHooks() call declares it twice", async () => {
        const { manager, declare, reverse, calledLimits } = setup();
        const [first, second] = (await resultsOf(await manager.resolveHooks([declare(1), declare(2)]))) as JavaHook[][];

        expect(first[0].method.handle).toEqual(second[0].method.handle);
        try {
          manager.registerHooks(first);
          manager.registerHooks(second);
          reverse(1);
        } finally {
          manager.unregisterHooks(first);
          manager.unregisterHooks(second);
        }

        expect(calledLimits).toEqual([1, 2]);
        expect(first[0].method.implementation).toBeNull();
      });

      // hooks A, B and C are told apart by their stack trace limits 1, 2 and 3
      for (const [removed, remaining] of [
        ["A", [2, 3]],
        ["B", [1, 3]],
        ["C", [1, 2]],
      ] as const) {
        it(`keeps recording with the other hooks when hook ${removed} of A, B and C is unregistered`, async () => {
          const { manager, resolve, reverse, calledLimits } = setup();
          const hooks = { A: await resolve(1), B: await resolve(2), C: await resolve(3) };
          manager.registerHooks(hooks.A);
          manager.registerHooks(hooks.B);
          manager.registerHooks(hooks.C);

          try {
            manager.unregisterHooks(hooks[removed]);
            expect(reverse(1)).toBe(-2147483648);
          } finally {
            manager.unregisterHooks([...hooks.A, ...hooks.B, ...hooks.C]);
          }

          expect(calledLimits).toEqual([...remaining]);
          expect(hooks.A[0].method.implementation).toBeNull();
        });
      }

      it("keeps recording with the remaining hook until the last one is unregistered", async () => {
        const { manager, resolve, reverse, calledLimits } = setup();
        const first = await resolve(1);
        const second = await resolve(2);
        const third = await resolve(3);
        manager.registerHooks(first);
        manager.registerHooks(second);
        manager.registerHooks(third);

        manager.unregisterHooks(second);
        reverse(1);
        manager.unregisterHooks(first);
        reverse(1);
        manager.unregisterHooks(third);
        reverse(1);

        expect(calledLimits).toEqual([1, 3, 3]);
        expect(first[0].method.implementation).toBeNull();
      });

      it("hooks the overload again after every hook was unregistered", async () => {
        const { manager, resolve, reverse, calledLimits } = setup();
        const first = await resolve(1);
        const second = await resolve(2);
        manager.registerHooks(first);
        manager.unregisterHooks(first);

        try {
          expect(manager.registerHooks(second)).toBe(1);
          reverse(1);
        } finally {
          manager.unregisterHooks(second);
        }

        expect(calledLimits).toEqual([2]);
      });

      it("ignores unregistering a hook that is not registered", async () => {
        const { manager, resolve, reverse, calledLimits } = setup();
        const first = await resolve(1);
        const second = await resolve(2);
        manager.registerHooks(first);

        try {
          manager.unregisterHooks(second);
          manager.unregisterHooks(second);
          reverse(1);
        } finally {
          manager.unregisterHooks(first);
        }

        expect(calledLimits).toEqual([1]);
      });

      it("records nothing once every hook is unregistered", async () => {
        const { manager, resolve, reverse, calledLimits } = setup();
        const first = await resolve(1);
        const second = await resolve(2);
        manager.registerHooks(first);
        manager.registerHooks(second);

        manager.unregisterHooks(first);
        manager.unregisterHooks(second);
        expect(reverse(1)).toBe(-2147483648);

        expect(calledLimits).toEqual([]);
        expect(first[0].method.implementation).toBeNull();
        expect(second[0].method.implementation).toBeNull();
      });

      it("records with the other hooks when one hook's filter does not match", async () => {
        const { manager, resolve, reverse, calledLimits, addEventToLog } = setup();
        const filtered = await resolve(1, { callerFilter: { equals: "never" } });
        const unfiltered = await resolve(2);

        try {
          manager.registerHooks(filtered);
          manager.registerHooks(unfiltered);
          expect(reverse(1)).toBe(-2147483648);
        } finally {
          manager.unregisterHooks(filtered);
          manager.unregisterHooks(unfiltered);
        }

        expect(calledLimits).toEqual([2]);
        expect(addEventToLog).toHaveBeenCalledTimes(1);
      });

      it("runs the original method once per call", async () => {
        // incrementAndGet() has a side effect on the test's own instance, which shows how often it ran
        const agent = { addEventToLog: fn() } as unknown as FrookyAgent;
        const manager = createTestHookManager(stackTrace, agent);
        const [first, second] = (await resultsOf(
          await manager.resolveHooks([
            javaHook("java.util.concurrent.atomic.AtomicInteger", "incrementAndGet"),
            javaHook("java.util.concurrent.atomic.AtomicInteger", "incrementAndGet"),
          ]),
        )) as JavaHook[][];
        const counter = Java.use("java.util.concurrent.atomic.AtomicInteger").$new(0);

        try {
          manager.registerHooks(first);
          manager.registerHooks(second);
          expect(counter.incrementAndGet()).toBe(1);
        } finally {
          manager.unregisterHooks(first);
          manager.unregisterHooks(second);
        }

        expect(counter.get()).toBe(1);
      });

      it("records the same hashCode, the instance's, from every hook", async () => {
        const agent = { addEventToLog: fn() } as unknown as FrookyAgent;
        const manager = createTestHookManager(stackTrace, agent);
        const declare = (): JavaHookDeclaration => javaHook("java.util.concurrent.atomic.AtomicInteger", "incrementAndGet");
        const [first, second] = (await resultsOf(await manager.resolveHooks([declare(), declare()]))) as JavaHook[][];
        const counter = Java.use("java.util.concurrent.atomic.AtomicInteger").$new(0);

        try {
          manager.registerHooks(first);
          manager.registerHooks(second);
          counter.incrementAndGet();
        } finally {
          manager.unregisterHooks(first);
          manager.unregisterHooks(second);
        }

        const events = (agent.addEventToLog as unknown as Mock).mock.calls
          .map((call) => call[0] as JavaHookEvent)
          .filter((event) => event.hashCode === formatHashCode(identityHashCode(counter)));
        expect(events).toHaveLength(2);
        expect(events.map((event) => event.methodType)).toEqual(["instance", "instance"]);
      });
    });

    it("records the instance's identity hash code, which stays the same while a content-based hashCode() changes", async () => {
      const agent = { addEventToLog: fn() } as unknown as FrookyAgent;
      const manager = createTestHookManager(stackTrace, agent);
      const [hooks] = (await resultsOf(await manager.resolveHooks([javaHook("java.util.BitSet", "set")]))) as JavaHook[][];
      const bits = Java.use("java.util.BitSet").$new();
      const expected = formatHashCode(identityHashCode(bits));

      try {
        manager.registerHooks(hooks);
        bits.set(1);
        bits.set(2);
      } finally {
        manager.unregisterHooks(hooks);
      }

      const events = (agent.addEventToLog as unknown as Mock).mock.calls
        .map((call) => call[0] as JavaHookEvent)
        .filter((event) => event.hashCode === expected);
      expect(events).toHaveLength(2);
      expect(formatHashCode(bits.hashCode())).not.toBe(expected);
    });

    it("gives an object decoded with `decoder: hashCode` the hashCode of the events about it", async () => {
      const agent = { addEventToLog: fn() } as unknown as FrookyAgent;
      const manager = createTestHookManager(stackTrace, agent);
      const or = { ...javaHook("java.util.BitSet", "or"), params: normalizeInputParams([["java.util.BitSet", "other", { decoder: "hashCode" }]]) };
      const [orHooks, setHooks] = (await resultsOf(await manager.resolveHooks([or, javaHook("java.util.BitSet", "set")]))) as JavaHook[][];
      const bits = Java.use("java.util.BitSet").$new();
      const other = Java.use("java.util.BitSet").$new();

      try {
        manager.registerHooks(orHooks);
        manager.registerHooks(setHooks);
        other.set(1);
        bits.or(other);
      } finally {
        manager.unregisterHooks(orHooks);
        manager.unregisterHooks(setHooks);
      }

      const events = (agent.addEventToLog as unknown as Mock).mock.calls.map((call) => call[0] as JavaHookEvent);
      const orEvent = events.find((event) => event.method === "or" && event.hashCode === formatHashCode(identityHashCode(bits)));
      const setEvent = events.find((event) => event.method === "set" && event.hashCode === formatHashCode(identityHashCode(other)));
      expect(orEvent?.argsIn).toEqual([{ type: "java.util.BitSet", name: "other", value: "java.util.BitSet", hashCode: setEvent?.hashCode }]);
    });

    it("records no hashCode for a static method", async () => {
      const { manager, reverse, addEventToLog } = setup();
      const [hooks] = (await resultsOf(await manager.resolveHooks([javaHook("java.lang.Integer", "reverse")]))) as JavaHook[][];

      try {
        manager.registerHooks(hooks);
        reverse(1);
      } finally {
        manager.unregisterHooks(hooks);
      }

      const event = addEventToLog.mock.calls[0][0] as JavaHookEvent;
      expect(event.methodType).toBe("static");
      expect(event.hashCode).toBeUndefined();
    });
  });

  describe("holdBack()", () => {
    it("runs the wait before the hooks and the original method, and keeps the method hooked without hooks", async () => {
      const order: string[] = [];
      const recordingStackTrace: PlatformStackTrace = {
        build: () => {
          order.push("hook");
          return { javaStackTrace: [], nativeStackTrace: [] };
        },
      };
      const manager = createTestHookManager(recordingStackTrace, { addEventToLog: fn() } as unknown as FrookyAgent);
      const [hooks] = (await resultsOf(await manager.resolveHooks([javaHook("java.lang.Integer", "reverse")]))) as JavaHook[][];
      const reverse = (value: number): number => Java.use("java.lang.Integer").reverse(value);
      try {
        manager.registerHooks(hooks);
        manager.holdBack(hooks[0].method, "reverse", () => order.push("wait"));

        expect(reverse(1)).toBe(-2147483648);
        expect(order).toEqual(["wait", "hook"]);

        manager.unregisterHooks(hooks);
        expect(reverse(1)).toBe(-2147483648);
        expect(order).toEqual(["wait", "hook", "wait"]);
      } finally {
        await manager.prepareDetach();
      }
      expect(hooks[0].method.implementation).toBeNull();
    });

    it("returns what removes the wait, which unhooks the method once nothing else is installed on it", async () => {
      const agent = { addEventToLog: fn() } as unknown as FrookyAgent;
      const manager = createTestHookManager(stackTrace, agent);
      const [hooks] = (await resultsOf(await manager.resolveHooks([javaHook("java.lang.Integer", "reverse")]))) as JavaHook[][];
      const reverse = (value: number): number => Java.use("java.lang.Integer").reverse(value);
      let waits = 0;
      try {
        manager.registerHooks(hooks);
        const remove = manager.holdBack(hooks[0].method, "reverse", () => waits++);
        reverse(1);
        expect(waits).toBe(1);

        remove();
        reverse(1);
        expect(waits).toBe(1);
        expect(agent.addEventToLog as unknown as Mock).toHaveBeenCalledTimes(2);

        const removeAgain = manager.holdBack(hooks[0].method, "reverse", () => waits++);
        manager.unregisterHooks(hooks);
        expect(hooks[0].method.implementation).not.toBeNull();
        removeAgain();
        expect(hooks[0].method.implementation).toBeNull();
        expect(reverse(1)).toBe(-2147483648);
        expect(waits).toBe(1);
      } finally {
        await manager.prepareDetach();
      }
    });
  });

  describe("prepareDetach()", () => {
    async function setup() {
      const agent = { addEventToLog: fn() } as unknown as FrookyAgent;
      const manager = createTestHookManager(stackTrace, agent);
      const [hooks] = await resultsOf(await manager.resolveHooks([javaHook("java.lang.Integer", "reverse")]));
      const reverse = (value: number): number => Java.use("java.lang.Integer").reverse(value);
      return { manager, hooks: hooks as JavaHook[], reverse, addEventToLog: agent.addEventToLog as unknown as Mock };
    }

    it("reverts every hooked method and resolves once their replacements are released", async () => {
      const { manager, hooks, reverse, addEventToLog } = await setup();
      manager.registerHooks(hooks);
      reverse(1);
      expect(addEventToLog).toHaveBeenCalledTimes(1);

      await manager.prepareDetach();

      expect(hooks[0].method.implementation).toBeNull();
      expect(reverse(1)).toBe(-2147483648);
      expect(addEventToLog).toHaveBeenCalledTimes(1);
    });

    it("installs no hook afterwards", async () => {
      const { manager, hooks } = await setup();

      await manager.prepareDetach();

      expect(manager.registerHooks(hooks)).toBe(0);
      expect(hooks[0].method.implementation).toBeNull();
    });
  });
});
