import Java from "frida-java-bridge";
import { FrookyAgent } from "../../FrookyAgent";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../../shared/defaultValues";
import { JavaHookDeclaration } from "../../shared/hook/hookDeclaration";
import { normalizeInputParams } from "../../shared/inputParsing/inputDecodableTypes";
import { HookSettings } from "../../shared/frookySettings";
import { logger } from "../../shared/logger";
import { PlatformStackTrace } from "../../shared/platformStackTrace";
import { FilterMismatchError, formatHashCode, sleepMilliseconds } from "../../shared/utils";
import { registerTestClass } from "../decoders/utils/registerTestClass";
import { waitUntil } from "../../shared/testSupport";
import { isWaiting, LaterHooks, Resolution, Waiting } from "../../shared/hook/hookManager";
import { filteredCallCount } from "../../shared/hook/hook";
import { AndroidStackTrace } from "../androidStackTrace";
import { JavaHookManager } from "./javaHookManager";
import { JavaHook } from "./javaHook";
import { JavaHookEvent } from "./javaHookEvent";
import { createTestHookManager } from "./testHookManager";

// resolveHooks() installs nothing, so it can run against always-loaded classes like java.lang.String
const stackTrace: PlatformStackTrace = { build: () => ({ javaStackTrace: [], nativeStackTrace: [] }) };
const frookyAgent = {} as FrookyAgent;

// true if `promise` hasn't settled within 100 ms
async function isPending(promise: Promise<unknown>): Promise<boolean> {
  return Promise.race([promise.then(() => false), sleepMilliseconds(100).then(() => true)]);
}

// what a Resolution that waits for its class or module waits on: `waiting` settles once that loads
async function waitingOf<T>(resolution: Resolution<T>): Promise<Waiting<T>> {
  const result = await resolution;
  if (!isWaiting(result)) throw new Error("expected the hook to wait for its class or module");
  return result;
}

// the result of a Resolution, also one that comes later
async function eventually<T>(resolution: Resolution<T>): Promise<T> {
  const result = await resolution;
  return isWaiting(result) ? result.waiting : result;
}

// the results of Resolutions that the first lookup or the lookups at targetReady decide
async function resultsOf<T>(resolutions: Resolution<T>[]): Promise<T[]> {
  return Promise.all(
    resolutions.map(async (resolution) => {
      const result = await resolution;
      if (isWaiting(result)) throw new Error("expected a result, not a hook that waits for its class or module");
      return result;
    }),
  );
}

function identityHashCode(object: Java.Wrapper): number {
  return Java.use("java.lang.System").identityHashCode(object);
}

function javaHook(javaClass: string, method: string): JavaHookDeclaration {
  return { javaClass, method, hookSettings: DEFAULT_HOOK_SETTINGS, decoderSettings: DEFAULT_BASE_DECODER_SETTINGS };
}

const greetMethod = { greet: { returnType: "java.lang.String", argumentTypes: [], implementation: () => "hi" } };

// the declaring class of each hook
function holders(hooks: JavaHook[] | null): string[] {
  return (hooks ?? []).map((hook) => hook.method.holder.$className);
}

// LaterHooks that records what it is given, by declaration index, and `remove(i)`, which removes declaration `i`
function removableLaterHooks(): LaterHooks<JavaHook[]> & { added: [number, JavaHook[]][]; remove: (index?: number) => void } {
  const removed = new Set<number>();
  const cancellations = new Map<number, (() => void)[]>();
  const later = {
    added: [] as [number, JavaHook[]][],
    wanted: (index: number) => !removed.has(index),
    installed: (index: number, hooks: JavaHook[]) => {
      later.added.push([index, hooks]);
    },
    onRemoved: (index: number, cancel: () => void) => {
      if (removed.has(index)) cancel();
      else cancellations.set(index, [...(cancellations.get(index) ?? []), cancel]);
    },
    remove: (index = 0) => {
      removed.add(index);
      for (const cancel of cancellations.get(index) ?? []) cancel();
      cancellations.delete(index);
    },
  };
  return later;
}

describe("JavaHookManager", () => {
  describe("resolveHooks()", () => {
    it("resolves an exact javaClass and hooks all overloads of the method", async () => {
      const manager = createTestHookManager(stackTrace, frookyAgent);

      const results = await resultsOf(await manager.resolveHooks([javaHook("java.lang.String", "length")]));

      expect(results).toHaveLength(1);
      const hooks = results[0] as JavaHook[];
      expect(hooks).not.toBeNull();
      expect(hooks.length).toBeGreaterThan(0);
      for (const hook of hooks) expect(hook.methodName).toBe("length");
    });

    it("hooks every overload of a method that has more than one", async () => {
      const manager = createTestHookManager(stackTrace, frookyAgent);

      const results = await resultsOf(await manager.resolveHooks([javaHook("java.lang.String", "indexOf")]));

      const hooks = results[0] as JavaHook[];
      expect(hooks).not.toBeNull();
      expect(hooks.length).toBeGreaterThan(1);
      for (const hook of hooks) expect(hook.methodName).toBe("indexOf");
    });

    it("keeps waiting for a javaClass that no class loader has", async () => {
      const manager = createTestHookManager(stackTrace, frookyAgent);
      try {
        const [result] = await manager.resolveHooks([javaHook("com.frooky.test.DoesNotExist", "foo")]);

        expect(await isPending((await waitingOf(result)).waiting)).toBe(true);
      } finally {
        await manager.prepareDetach();
      }
    });

    it("installs the hooks of a class in a class loader created later while the class loader is created", async () => {
      const manager = createTestHookManager(stackTrace, frookyAgent);
      const registerHooks = spyOn(manager, "registerHooks");
      const javaClass = `com.frooky.test.LateClass${Date.now()}`;
      try {
        const [result] = await manager.resolveHooks([javaHook(javaClass, "greet")]);
        expect(registerHooks).not.toHaveBeenCalled();
        // in a new DexClassLoader, which Java.use() doesn't search
        registerTestClass({ name: javaClass, methods: { greet: { returnType: "java.lang.String", argumentTypes: [], implementation: () => "hi" } } });

        // no await since registerTestClass(): the hook was installed while its class loader was created
        expect(registerHooks).toHaveBeenCalledTimes(1);
        const hooks = (await eventually(result))!;
        expect(hooks[0].method.holder.$className).toBe(javaClass);
        expect(manager.registerHooks(hooks)).toBe(1);
      } finally {
        registerHooks.mockRestore();
        await manager.prepareDetach();
      }
    });

    it("installs the hooks of a wildcard match in a class loader created later while the class loader is created", async () => {
      const manager = createTestHookManager(stackTrace, frookyAgent);
      const registerHooks = spyOn(manager, "registerHooks");
      const javaPackage = `com.frooky.test.late${Date.now()}`;
      try {
        const [result] = await manager.resolveHooks([javaHook(`${javaPackage}.*`, "greet")]);
        expect(registerHooks).not.toHaveBeenCalled();
        registerTestClass({
          name: `${javaPackage}.LateClass`,
          methods: { greet: { returnType: "java.lang.String", argumentTypes: [], implementation: () => "hi" } },
        });

        // no await since registerTestClass(): the hook was installed while its class loader was created
        expect(registerHooks).toHaveBeenCalledTimes(1);
        const hooks = (await eventually(result))!;
        expect(hooks.map((hook) => hook.method.holder.$className)).toEqual([`${javaPackage}.LateClass`]);
      } finally {
        registerHooks.mockRestore();
        await manager.prepareDetach();
      }
    });

    it("finds a class with `classLoader` only in instances of that class loader, when one of them loads it", async () => {
      const manager = createTestHookManager(stackTrace, frookyAgent);
      const registerHooks = spyOn(manager, "registerHooks");
      const suffix = Date.now();
      const target = registerTestClass({
        name: `com.frooky.test.PluginClass${suffix}`,
        methods: { greet: { returnType: "java.lang.String", argumentTypes: [], implementation: () => "hi" } },
      });
      // a custom class loader that doesn't extend BaseDexClassLoader and returns the plugin class
      const pluginLoader = registerTestClass({
        name: `com.frooky.test.PluginLoader${suffix}`,
        superClass: Java.use("java.lang.ClassLoader"),
        methods: {
          loadClass: [
            {
              returnType: "java.lang.Class",
              argumentTypes: ["java.lang.String"],
              implementation: (name: string) => (name === target.$className ? target.class : null),
            },
          ],
        },
      });
      try {
        const [result] = await manager.resolveHooks([{ ...javaHook(target.$className, "greet"), classLoader: pluginLoader.$className }]);
        // the class exists in its own class loader, but no instance of the custom class loader loaded it yet
        const { waiting } = await waitingOf(result);
        expect(await isPending(waiting)).toBe(true);
        expect(registerHooks).not.toHaveBeenCalled();
        pluginLoader.$new().loadClass(target.$className);

        // no await since loadClass(): the hook was installed before loadClass() returned the class
        expect(registerHooks).toHaveBeenCalledTimes(1);
        const hooks = (await waiting)!;
        expect(hooks[0].method.holder.$className).toBe(target.$className);
      } finally {
        registerHooks.mockRestore();
        await manager.prepareDetach();
      }
    });

    it("keeps matching a wildcard javaClass in the class loaders created later, and passes their hooks to LaterHooks", async () => {
      const manager = createTestHookManager(stackTrace, frookyAgent);
      const later = removableLaterHooks();
      const javaPackage = `com.frooky.test.later${Date.now()}`;
      try {
        const [result] = await manager.resolveHooks([javaHook(`${javaPackage}.*`, "greet")], undefined, later);
        const { waiting } = await waitingOf(result);
        // each in a class loader of its own
        registerTestClass({ name: `${javaPackage}.First`, methods: greetMethod });
        registerTestClass({ name: `${javaPackage}.Second`, methods: greetMethod });

        const first = await waiting;
        expect(holders(first)).toEqual([`${javaPackage}.First`]);
        expect(later.added.map(([index, hooks]) => [index, holders(hooks)])).toEqual([[0, [`${javaPackage}.Second`]]]);
        expect(manager.describeInstalledHook(later.added[0][1][0])).toBe(`${javaPackage}.Second.greet`);

        later.remove();
        registerTestClass({ name: `${javaPackage}.Third`, methods: greetMethod });
        expect(later.added).toHaveLength(1);
      } finally {
        await manager.prepareDetach();
      }
    });

    it("keeps matching a wildcard javaClass with `classLoader` in every class an instance of it loads, each class once", async () => {
      const manager = createTestHookManager(stackTrace, frookyAgent);
      const registerHooks = spyOn(manager, "registerHooks");
      const later = removableLaterHooks();
      const suffix = Date.now();
      const javaPackage = `com.frooky.test.plugin${suffix}`;
      const classes = ["First", "Second"].map((name) => registerTestClass({ name: `${javaPackage}.${name}`, methods: greetMethod }));
      const pluginLoader = registerTestClass({
        name: `com.frooky.test.WildcardPluginLoader${suffix}`,
        superClass: Java.use("java.lang.ClassLoader"),
        methods: {
          loadClass: [
            {
              returnType: "java.lang.Class",
              argumentTypes: ["java.lang.String"],
              implementation: (name: string) => classes.find((javaClass) => javaClass.$className === name)?.class ?? null,
            },
          ],
        },
      });
      try {
        const [result] = await manager.resolveHooks(
          [{ ...javaHook(`${javaPackage}.*`, "greet"), classLoader: pluginLoader.$className }],
          undefined,
          later,
        );
        const { waiting } = await waitingOf(result);
        const loader = pluginLoader.$new();
        loader.loadClass(`${javaPackage}.First`);
        loader.loadClass(`${javaPackage}.First`);
        loader.loadClass(`${javaPackage}.Second`);

        expect(holders(await waiting)).toEqual([`${javaPackage}.First`]);
        expect(later.added.map(([index, hooks]) => [index, holders(hooks)])).toEqual([[0, [`${javaPackage}.Second`]]]);
        expect(registerHooks).toHaveBeenCalledTimes(2);
      } finally {
        registerHooks.mockRestore();
        await manager.prepareDetach();
      }
    });

    it("stops looking for a class once every declaration that waits for it is removed", async () => {
      const manager = createTestHookManager(stackTrace, frookyAgent);
      const registerHooks = spyOn(manager, "registerHooks");
      const later = removableLaterHooks();
      const javaClass = `com.frooky.test.RemovedWhileWaiting${Date.now()}`;
      try {
        const [kept, removed] = await manager.resolveHooks([javaHook(javaClass, "greet"), javaHook(javaClass, "greet")], undefined, later);
        const keptWaiting = (await waitingOf(kept)).waiting;
        const removedWaiting = (await waitingOf(removed)).waiting;
        later.remove(1);
        registerTestClass({ name: javaClass, methods: greetMethod });

        // the other declaration still waited for the class
        expect(holders(await keptWaiting)).toEqual([javaClass]);
        expect(await removedWaiting).toBeNull();
        expect(registerHooks).toHaveBeenCalledTimes(1);

        const otherClass = `${javaClass}Other`;
        const otherLater = removableLaterHooks();
        const [result] = await manager.resolveHooks([javaHook(otherClass, "greet")], undefined, otherLater);
        const { waiting } = await waitingOf(result);
        otherLater.remove();
        registerTestClass({ name: otherClass, methods: greetMethod });

        expect(registerHooks).toHaveBeenCalledTimes(1);
        expect(await isPending(waiting)).toBe(true);
      } finally {
        registerHooks.mockRestore();
        await manager.prepareDetach();
      }
    });

    it("settles the Resolution of a lookup stopped before targetReady as waiting", async () => {
      const agent = { targetReady: new Promise<void>(() => {}) } as unknown as FrookyAgent;
      const manager = createTestHookManager(stackTrace, agent);
      const later = removableLaterHooks();
      try {
        const [result] = await manager.resolveHooks([javaHook("com.frooky.test.*.NeverLoaded", "greet")], undefined, later);
        expect(await isPending(result as Promise<unknown>)).toBe(true);

        later.remove();

        expect(await isPending((await waitingOf(result)).waiting)).toBe(true);
      } finally {
        await manager.prepareDetach();
      }
    });

    it("returns null when the method does not exist on an otherwise resolved class", async () => {
      const manager = createTestHookManager(stackTrace, frookyAgent);

      const results = await resultsOf(await manager.resolveHooks([javaHook("java.lang.String", "thisMethodDoesNotExist")]));

      expect(results).toEqual([null]);
    });

    it("resolves a wildcard javaClass to every matching class", async () => {
      const manager = createTestHookManager(stackTrace, frookyAgent);
      try {
        // CRC32 and Adler32 both declare getValue(), and '*' matches one segment only: it doesn't reach
        // classes in subpackages. Matches are installed right away, so not on methods the app calls all the time.
        const results = await resultsOf(await manager.resolveHooks([javaHook("java.util.zip.*", "getValue")]));

        const hooks = results[0] as JavaHook[];
        expect(hooks).not.toBeNull();
        const classes = hooks.map((hook) => hook.method.holder.$className);
        expect(classes.length).toBeGreaterThan(0);
        for (const name of classes) expect(name).toMatch(/^java\.util\.zip\.[^.]+$/);
      } finally {
        await manager.prepareDetach();
      }
    });

    it("keeps waiting for a wildcard javaClass that matches no class", async () => {
      const manager = createTestHookManager(stackTrace, frookyAgent);
      try {
        const [result] = await manager.resolveHooks([javaHook("com.frooky.test.*.DoesNotExist", "foo")]);

        expect(await isPending((await waitingOf(result)).waiting)).toBe(true);
      } finally {
        await manager.prepareDetach();
      }
    });

    it("processes hooks for different classes independently", async () => {
      const manager = createTestHookManager(stackTrace, frookyAgent);

      const results = await resultsOf(await manager.resolveHooks([javaHook("java.lang.String", "length"), javaHook("java.lang.Object", "hashCode")]));

      expect(results).toHaveLength(2);
      for (const hooks of results) expect(hooks?.length).toBeGreaterThan(0);
    });

    it("resolves returns with the method's return type and the declared decoder settings", async () => {
      const manager = createTestHookManager(stackTrace, frookyAgent);
      const returnSettings = { ...DEFAULT_DECODER_SETTINGS, decoder: "hashCode" as const };
      const hook: JavaHookDeclaration = {
        javaClass: "java.lang.String",
        method: "indexOf",
        hookSettings: DEFAULT_HOOK_SETTINGS,
        decoderSettings: DEFAULT_BASE_DECODER_SETTINGS,
        params: normalizeInputParams(["int"]),
        returns: returnSettings,
      };

      const results = await resultsOf(await manager.resolveHooks([hook]));
      const hooks = results[0] as JavaHook[];

      expect(hooks).toHaveLength(1);
      expect(hooks[0].returns).toEqual({
        type: "int",
        declaringClass: "java.lang.String",
        settings: returnSettings,
      });
    });

    it("falls back to the hook's decoderSettings on returns when the hook does not declare returns", async () => {
      const manager = createTestHookManager(stackTrace, frookyAgent);
      const hook: JavaHookDeclaration = {
        javaClass: "java.lang.String",
        method: "indexOf",
        hookSettings: DEFAULT_HOOK_SETTINGS,
        decoderSettings: DEFAULT_BASE_DECODER_SETTINGS,
        params: normalizeInputParams(["int"]),
      };

      const results = await resultsOf(await manager.resolveHooks([hook]));
      const hooks = results[0] as JavaHook[];

      expect(hooks).toHaveLength(1);
      expect(hooks[0].returns).toEqual({
        type: "int",
        declaringClass: "java.lang.String",
        settings: DEFAULT_BASE_DECODER_SETTINGS,
      });
    });
  });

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

  describe("a method the hooked class inherits", () => {
    // java.util.Stack inherits addElement() from java.util.Vector
    function setup() {
      const agent = { addEventToLog: fn() } as unknown as FrookyAgent;
      const manager = createTestHookManager(stackTrace, agent);
      const resolve = async (javaClass: string) =>
        (await resultsOf(await manager.resolveHooks([javaHook(javaClass, "addElement")])))[0] as JavaHook[];
      // Filter to this test's calls in case background threads touch Vector.
      const events = (): JavaHookEvent[] =>
        (agent.addEventToLog as unknown as Mock).mock.calls
          .map(([event]) => event as JavaHookEvent)
          .filter((event) => ["in a stack", "in a vector"].includes(String(event.argsIn?.[0]?.value?.value ?? event.argsIn?.[0]?.value)));
      const stack = Java.use("java.util.Stack").$new();
      const vector = Java.use("java.util.Vector").$new();
      return { manager, resolve, events, stack, vector };
    }

    it("records only the calls on instances of the hooked class, as calls of that class", async () => {
      const { manager, resolve, events, stack, vector } = setup();
      const hooks = await resolve("java.util.Stack");

      try {
        expect(manager.registerHooks(hooks)).toBe(1);
        expect(manager.describeInstalledHook(hooks[0])).toBe("java.util.Stack.addElement");
        vector.addElement("in a vector");
        stack.addElement("in a stack");
      } finally {
        manager.unregisterHooks(hooks);
      }

      expect(events()).toHaveLength(1);
      const [event] = events();
      expect(event.javaClass).toBe("java.util.Stack");
      expect(event.declaringClass).toBe("java.util.Vector");
      expect(event.method).toBe("addElement");
      expect(event.hashCode).toBe(formatHashCode(identityHashCode(stack)));
      const keys = Object.keys(JSON.parse(JSON.stringify(event)));
      const order = [
        "id",
        "timestamp",
        "type",
        "javaClass",
        "declaringClass",
        "method",
        "methodType",
        "hashCode",
        "argsIn",
        "argsOut",
        "returnValue",
        "stackTrace",
      ];
      expect(keys).toEqual(order.filter((key) => keys.includes(key)));
      expect(keys).toContain("declaringClass");
      // the call on the Vector
      expect(hooks[0].filteredCalls).toBeGreaterThan(0);
      // both ran the original method
      expect(vector.size()).toBe(1);
      expect(stack.size()).toBe(1);
    });

    it("records a call once per hook: for the declaring class and for the class that inherits the method", async () => {
      const { manager, resolve, events, stack, vector } = setup();
      const inherited = await resolve("java.util.Stack");
      const declared = await resolve("java.util.Vector");

      try {
        manager.registerHooks(inherited);
        manager.registerHooks(declared);
        vector.addElement("in a vector");
        stack.addElement("in a stack");
      } finally {
        manager.unregisterHooks(inherited);
        manager.unregisterHooks(declared);
      }

      expect(events().map((event) => [event.javaClass, event.declaringClass, event.argsIn![0].value])).toEqual([
        ["java.util.Vector", undefined, { type: "java.lang.String", value: "in a vector" }],
        ["java.util.Stack", "java.util.Vector", { type: "java.lang.String", value: "in a stack" }],
        ["java.util.Vector", undefined, { type: "java.lang.String", value: "in a stack" }],
      ]);
    });

    it("checks the instance without invoking Object methods, so the methods of java.lang.Object can be hooked", async () => {
      const agent = { addEventToLog: fn() } as unknown as FrookyAgent;
      const manager = createTestHookManager(stackTrace, agent);
      const declarations = ["hashCode", "toString", "equals"].map((method) => javaHook("java.util.Stack", method));
      const hooks = (await resultsOf(await manager.resolveHooks(declarations))).flatMap((resolved) => resolved as JavaHook[]);
      const stack = Java.use("java.util.Stack").$new();
      const vector = Java.use("java.util.Vector").$new();

      try {
        expect(manager.registerHooks(hooks)).toBe(hooks.length);
        expect(stack.equals(stack)).toBe(true);
        expect(vector.equals(vector)).toBe(true);
        expect(typeof stack.hashCode()).toBe("number");
        expect(vector.toString()).toBe("[]");
      } finally {
        manager.unregisterHooks(hooks);
      }

      const equalsEvents = (agent.addEventToLog as unknown as Mock).mock.calls
        .map(([event]) => event as JavaHookEvent)
        .filter((event) => event.method === "equals" && event.hashCode === formatHashCode(identityHashCode(stack)));
      expect(equalsEvents.map((event) => [event.javaClass, event.declaringClass])).toEqual([["java.util.Stack", "java.util.Vector"]]);
    });

    it("releases the class it checks the instances with once the hook is unregistered and no call is in it", async () => {
      const { manager, resolve, events, stack } = setup();
      const hooks = await resolve("java.util.Stack");
      const retain = spyOn(Java, "retain");
      let receiverClass: Java.Wrapper | undefined;
      try {
        manager.registerHooks(hooks);
        // a class loader retained for a ClassFactory that exists already is released right away
        receiverClass = retain.mock.results
          .map(({ value }) => value as Java.Wrapper)
          .find((retained) => retained.$h !== undefined && retained.$className === "java.lang.Class");
      } finally {
        retain.mockRestore();
      }
      expect(receiverClass).toBeDefined();
      stack.addElement("in a stack");
      expect(events()).toHaveLength(1);

      manager.unregisterHooks(hooks);
      expect(hooks[0].method.implementation).toBeNull();
      expect(receiverClass!.$h).toBeDefined();
      await waitUntil(() => receiverClass!.$h === undefined, "the release of the receiver class");
    });

    it("has no declaringClass in the events of a method the class declares itself", async () => {
      const { manager, resolve, events, vector } = setup();
      const hooks = await resolve("java.util.Vector");

      try {
        manager.registerHooks(hooks);
        vector.addElement("in a vector");
      } finally {
        manager.unregisterHooks(hooks);
      }

      expect(events()).toHaveLength(1);
      expect("declaringClass" in JSON.parse(JSON.stringify(events()[0]))).toBe(false);
    });
  });

  describe("a method that throws", () => {
    it("records the call with its exception instead of a return value, and lets the caller handle the exception", async () => {
      const agent = { addEventToLog: fn() } as unknown as FrookyAgent;
      const manager = createTestHookManager(stackTrace, agent);
      const errorSpy = spyOn(logger, "error");
      const [hooks] = (await resultsOf(await manager.resolveHooks([javaHook("java.lang.Integer", "parseInt")]))) as JavaHook[][];
      const Integer = Java.use("java.lang.Integer");
      let thrown: unknown;

      try {
        manager.registerHooks(hooks);
        expect(Integer.parseInt("42")).toBe(42);
        try {
          Integer.parseInt("frooky-no-number");
        } catch (e) {
          thrown = e;
        }
      } finally {
        manager.unregisterHooks(hooks);
      }
      const errors = errorSpy.mock.calls.length;
      errorSpy.mockRestore();

      expect(String(thrown)).toContain("java.lang.NumberFormatException");
      const events = (agent.addEventToLog as unknown as Mock).mock.calls
        .map(([event]) => JSON.parse(JSON.stringify(event)))
        .filter((event) => ["42", "frooky-no-number"].includes(event.argsIn[0].value));
      // parseInt(String) calls parseInt(String, int), which is hooked too
      const returned = events.filter((event) => event.argsIn[0].value === "42");
      const threw = events.filter((event) => event.argsIn[0].value === "frooky-no-number");
      for (const event of returned) {
        expect(event.returnValue.value).toBe(42);
        expect(event).not.toHaveProperty("exception");
      }
      expect(threw).toHaveLength(returned.length);
      for (const event of threw) {
        expect(event.exception).toContain("java.lang.NumberFormatException");
        expect(event.exception).toContain("frooky-no-number");
        expect(event).not.toHaveProperty("returnValue");
        expect(event.javaClass).toBe("java.lang.Integer");
        expect(event.methodType).toBe("static");
      }
      expect(errors).toBe(0);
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

  describe("calls made by hook code", () => {
    function eventsOf(agent: FrookyAgent, method: string, instance?: Java.Wrapper): JavaHookEvent[] {
      const hashCode = instance ? formatHashCode(identityHashCode(instance)) : undefined;
      return (agent.addEventToLog as unknown as Mock).mock.calls
        .map((call) => call[0] as JavaHookEvent)
        .filter((event) => event.method === method && (hashCode === undefined || event.hashCode === hashCode));
    }

    it("runs a hooked method that the hook's own code calls without its hooks", async () => {
      const reverse = (value: number): number => Java.use("java.lang.Integer").reverse(value);
      const innerResults: number[] = [];
      // stands in for a decoder or a stack trace that calls the hooked method
      const reentrantStackTrace: PlatformStackTrace = {
        build: () => {
          innerResults.push(reverse(5));
          return { javaStackTrace: [], nativeStackTrace: [] };
        },
      };
      const agent = { addEventToLog: fn() } as unknown as FrookyAgent;
      const manager = createTestHookManager(reentrantStackTrace, agent);
      const [hooks] = (await resultsOf(await manager.resolveHooks([javaHook("java.lang.Integer", "reverse")]))) as JavaHook[][];

      try {
        manager.registerHooks(hooks);
        expect(reverse(1)).toBe(-2147483648);
      } finally {
        manager.unregisterHooks(hooks);
      }

      expect(innerResults).toEqual([-1610612736]);
      expect(eventsOf(agent, "reverse")).toHaveLength(1);
    });

    it("records the hooked methods that the original method calls", async () => {
      const Nested = registerTestClass({
        name: `frooky.test.NestedCalls${Date.now()}`,
        methods: {
          inner: { returnType: "int", argumentTypes: ["int"], implementation: (n: number) => n + 1 },
          outer: {
            returnType: "int",
            argumentTypes: ["int"],
            implementation: function (this: Java.Wrapper, n: number) {
              return this.inner(n) * 2;
            },
          },
        },
      });
      const agent = { addEventToLog: fn() } as unknown as FrookyAgent;
      const manager = createTestHookManager(stackTrace, agent);
      const hooks = (await resultsOf(
        await manager.resolveHooks([javaHook(Nested.$className, "outer"), javaHook(Nested.$className, "inner")]),
      )) as JavaHook[][];
      const nested = Nested.$new();

      try {
        hooks.forEach((h) => manager.registerHooks(h));
        expect(nested.outer(1)).toBe(4);
      } finally {
        manager.unregisterHooks(hooks.flat());
      }

      expect(eventsOf(agent, "outer", nested)).toHaveLength(1);
      expect(eventsOf(agent, "inner", nested)).toHaveLength(1);
    });

    // frida-java-bridge and the decoders call these methods while they handle a hook
    it("hooks ArrayList.add(), StringBuilder.append() and StringBuilder.toString() without recursing", async () => {
      const agent = { addEventToLog: fn() } as unknown as FrookyAgent;
      const manager = createTestHookManager(stackTrace, agent);
      const hooks = (await resultsOf(
        await manager.resolveHooks([
          javaHook("java.util.ArrayList", "add"),
          javaHook("java.lang.StringBuilder", "append"),
          javaHook("java.lang.StringBuilder", "toString"),
        ]),
      )) as JavaHook[][];
      const list = Java.use("java.util.ArrayList").$new();
      const builder = Java.use("java.lang.StringBuilder").$new();

      try {
        hooks.forEach((h) => manager.registerHooks(h));
        list.add(Java.use("java.lang.String").$new("item"));
        builder.append("text");
        expect(builder.toString()).toBe("text");
      } finally {
        manager.unregisterHooks(hooks.flat());
      }

      // add(Object) and append(String) also call other overloads of themselves, which are recorded too
      expect(list.size()).toBe(1);
      expect(eventsOf(agent, "add", list).map((event) => event.argsIn!.length)).toContain(1);
      expect(eventsOf(agent, "append", builder).map((event) => event.argsIn![0].type)).toContain("java.lang.String");
      expect(eventsOf(agent, "toString", builder)).toHaveLength(1);
    });

    it("hooks the methods that a stack trace is read with, with a stack trace and a callerFilter", async () => {
      const recorded: JavaHookEvent[] = [];
      const agent = { addEventToLog: (event: JavaHookEvent) => recorded.push(event) } as unknown as FrookyAgent;
      const manager = createTestHookManager(AndroidStackTrace, agent);
      const hookSettings: HookSettings = { ...DEFAULT_HOOK_SETTINGS, javaStackTrace: true, callerFilter: { not: { contains: "matches.nothing" } } };
      const methods: [javaClass: string, method: string][] = [
        ["android.util.Log", "getStackTraceString"],
        ["java.lang.Throwable", "printStackTrace"],
        ["java.lang.Throwable", "getStackTrace"],
        ["java.lang.StackTraceElement", "toString"],
        ["java.io.StringWriter", "write"],
        ["java.lang.StringBuilder", "toString"],
      ];
      const hooks = (await resultsOf(
        await manager.resolveHooks(methods.map(([javaClass, method]) => ({ ...javaHook(javaClass, method), hookSettings }))),
      )) as JavaHook[][];
      const throwable = Java.use("java.lang.Throwable").$new();

      try {
        hooks.forEach((h) => manager.registerHooks(h));
        expect(Java.use("android.util.Log").getStackTraceString(throwable)).toContain("java.lang.Throwable");
      } finally {
        manager.unregisterHooks(hooks.flat());
      }

      // Like sending the events, as unhooked methods are only released once the stacks that can have them are read.
      const stacks = new Map(recorded.map((event) => [event, event.stackTrace?.javaStackTrace]));
      expect([...stacks.values()]).not.toContain(undefined);
      const events = recorded.filter(({ method }) => method === "getStackTraceString");
      expect(events).toHaveLength(1);
      expect(events[0].stackTrace!.javaStackTrace[0]).toMatch(/^android\.util\.Log\.getStackTraceString \(/);
    });

    // a new class loader's ClassFactory converts values with types that haven't been used yet
    it("hooks StringBuilder.toString() of a new ClassFactory without recursing", () => {
      const parent = Java.use("java.lang.ClassLoader").getSystemClassLoader();
      const loader = Java.use("dalvik.system.PathClassLoader").$new("", parent);
      const factory = Java.ClassFactory.get(Java.retain(loader));
      const StringBuilder = factory.use("java.lang.StringBuilder");
      const hook: JavaHook = {
        methodName: "toString",
        methodType: "instance",
        method: (StringBuilder.toString as unknown as Java.MethodDispatcher).overload(),
        params: [],
        returns: { type: "java.lang.String", declaringClass: "java.lang.StringBuilder", settings: DEFAULT_DECODER_SETTINGS },
        hookSettings: DEFAULT_HOOK_SETTINGS,
        decoderSettings: DEFAULT_BASE_DECODER_SETTINGS,
      };
      const agent = { addEventToLog: fn() } as unknown as FrookyAgent;
      const manager = createTestHookManager(stackTrace, agent);
      const builder = StringBuilder.$new("text");

      try {
        manager.registerHooks([hook]);
        expect(builder.toString()).toBe("text");
      } finally {
        manager.unregisterHooks([hook]);
      }

      expect(eventsOf(agent, "toString", builder)).toHaveLength(1);
    });

    it("warns when hooking a method that already has an implementation", async () => {
      const agent = { addEventToLog: fn() } as unknown as FrookyAgent;
      const manager = createTestHookManager(stackTrace, agent);
      const [hooks] = (await resultsOf(await manager.resolveHooks([javaHook("java.lang.Long", "toOctalString")]))) as JavaHook[][];
      const method = hooks[0].method;
      const warnSpy = spyOn(logger, "warn");
      method.implementation = () => "existing";

      try {
        expect(manager.registerHooks(hooks)).toBe(1);
        expect(String(Java.use("java.lang.Long").toOctalString(8))).toBe("10");
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(String(warnSpy.mock.calls[0][0])).toContain("java.lang.Long.toOctalString is already hooked");
      } finally {
        warnSpy.mockRestore();
        manager.unregisterHooks(hooks);
      }
    });

    it("decodes Android framework Bundle.putString with declaringClass and Uri.parse getters", async () => {
      const events: JavaHookEvent[] = [];
      const agent = { addEventToLog: (event: JavaHookEvent) => events.push(event) } as unknown as FrookyAgent;
      const manager = createTestHookManager(stackTrace, agent);
      const declarations: JavaHookDeclaration[] = [
        javaHook("android.os.Bundle", "putString"),
        {
          ...javaHook("android.net.Uri", "parse"),
          params: normalizeInputParams(["java.lang.String"], DEFAULT_DECODER_SETTINGS),
          returns: { ...DEFAULT_DECODER_SETTINGS, decoder: "getters" },
        },
      ];
      const hooks = (await resultsOf(await manager.resolveHooks(declarations))).flatMap((resolved) => resolved as JavaHook[]);
      const Bundle = Java.use("android.os.Bundle");
      const Uri = Java.use("android.net.Uri");

      try {
        expect(manager.registerHooks(hooks)).toBe(hooks.length);
        Bundle.$new().putString("frooky_unit_user", "alice");
        Uri.parse("https://example.org/frooky-unit");
      } finally {
        manager.unregisterHooks(hooks);
      }

      const bundleEvent = events.find((e) => e.javaClass === "android.os.Bundle" && e.argsIn?.[0]?.value === "frooky_unit_user");
      expect(bundleEvent?.declaringClass).toBe("android.os.BaseBundle");
      expect(bundleEvent?.argsIn?.map((arg) => arg.value)).toEqual(["frooky_unit_user", "alice"]);

      const uriEvent = events.find((e) => e.javaClass === "android.net.Uri" && e.argsIn?.[0]?.value === "https://example.org/frooky-unit");
      expect(uriEvent?.returnValue?.value).toContainEqual({ name: "host", type: "java.lang.String", value: "example.org" });
    });
  });
});

export {};
