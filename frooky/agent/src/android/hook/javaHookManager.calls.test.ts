import Java from "frida-java-bridge";
import type { FrookyAgent } from "../../FrookyAgent";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../../shared/defaultValues";
import type { JavaHookDeclaration } from "../../shared/hook/hookDeclaration";
import { normalizeInputParams } from "../../shared/inputParsing/inputDecodableTypes";
import type { HookSettings } from "../../shared/frookySettings";
import { logger } from "../../shared/logger";
import type { PlatformStackTrace } from "../../shared/platformStackTrace";
import { formatHashCode } from "../../shared/utils";
import { registerTestClass } from "../decoders/utils/registerTestClass";
import { waitUntil } from "../../shared/testSupport";
import { AndroidStackTrace } from "../androidStackTrace";
import type { JavaHook } from "./javaHook";
import type { JavaHookEvent } from "./javaHookEvent";
import { createTestHookManager } from "./testHookManager";
import { stackTrace, resultsOf, identityHashCode, javaHook } from "./javaHookTestSupport";

describe("JavaHookManager", () => {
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
        "kind",
        "hookFiles",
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
