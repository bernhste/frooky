import Java from "frida-java-bridge";
import type { FrookyAgent } from "../../FrookyAgent";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../../shared/defaultValues";
import type { JavaHookDeclaration } from "../../shared/hook/hookDeclaration";
import { normalizeInputParams } from "../../shared/inputParsing/inputDecodableTypes";
import { registerTestClass } from "../decoders/utils/registerTestClass";
import type { JavaHook } from "./javaHook";
import { createTestHookManager } from "./testHookManager";
import {
  stackTrace,
  frookyAgent,
  isPending,
  waitingOf,
  eventually,
  resultsOf,
  javaHook,
  greetMethod,
  holders,
  removableLaterHooks,
} from "./javaHookTestSupport";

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
});
