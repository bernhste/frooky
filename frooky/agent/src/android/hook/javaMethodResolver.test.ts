import Java from "frida-java-bridge";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../../shared/defaultValues";
import type { JavaHookDeclaration } from "../../shared/hook/hookDeclaration";
import { toFridaTypeName } from "../../shared/inputParsing/inputJavaNames";
import { logger } from "../../shared/logger";
import { setFridaTypesInLogs } from "../../shared/logTypeName";
import { registerTestClass } from "../decoders/utils/registerTestClass";
import { resolveMethodHooks } from "./javaMethodResolver";

function javaHook(method: string, overrides: Partial<JavaHookDeclaration> = {}): JavaHookDeclaration {
  return { javaClass: "java.lang.String", method, hookSettings: DEFAULT_HOOK_SETTINGS, decoderSettings: DEFAULT_BASE_DECODER_SETTINGS, ...overrides };
}

describe("resolveMethodHooks()", () => {
  const string = () => Java.use("java.lang.String");

  it("resolves every overload, with params from their argument types", () => {
    const hooks = resolveMethodHooks([string()], javaHook("indexOf"))!;

    expect(hooks).toHaveLength(string().indexOf.overloads.length);
    const intOverload = hooks.find((hook) => hook.method.argumentTypes.map((t) => t.className).join(",") === "int");
    expect(intOverload!.params).toEqual([{ type: "int", direction: "in", declaringClass: "java.lang.String", settings: DEFAULT_DECODER_SETTINGS }]);
  });

  it("resolves only the declared overload, and none if it doesn't exist", () => {
    const resolve = (type: string) =>
      resolveMethodHooks([string()], javaHook("indexOf", { params: [{ type, direction: "in" as const, settings: DEFAULT_DECODER_SETTINGS }] }));

    const hooks = resolve("int")!;

    expect(hooks).toHaveLength(1);
    expect(hooks[0].params![0].declaringClass).toBe("java.lang.String");
    expect(resolve("java.lang.Thread")).toBeNull();
  });

  it("resolves the overload without parameters for empty params", () => {
    const hooks = resolveMethodHooks([Java.use("java.lang.Object")], javaHook("wait", { javaClass: "java.lang.Object", params: [] }))!;

    expect(hooks.map((hook) => [hook.params, hook.method.argumentTypes.length])).toEqual([[[], 0]]);
  });

  it("applies returns without params to every overload", () => {
    const returns = { ...DEFAULT_DECODER_SETTINGS, decoder: "hex" as const };

    const hooks = resolveMethodHooks([string()], javaHook("indexOf", { returns }))!;

    expect(hooks).toHaveLength(string().indexOf.overloads.length);
    for (const hook of hooks) expect(hook.returns).toEqual({ type: "int", declaringClass: "java.lang.String", settings: returns });
  });

  it("resolves an overload with nested classes written with '.', with the real types of the method", () => {
    const param = (type: string) => ({ type, direction: "in" as const, settings: DEFAULT_DECODER_SETTINGS });
    const resolve = (javaClass: string, method: string, type: string) =>
      resolveMethodHooks([Java.use(javaClass)], javaHook(method, { javaClass, params: [param(type)] }))!;

    const direct = resolve("android.content.ClipData", "addItem", "android.content.ClipData.Item");
    const array = resolve("android.app.Notification$Builder", "setActions", "[Landroid.app.Notification.Action;");
    const inherited = resolve("android.app.ListActivity", "registerActivityLifecycleCallbacks", "android.app.Application.ActivityLifecycleCallbacks");

    expect(direct.map((hook) => hook.params![0].type)).toEqual(["android.content.ClipData$Item"]);
    expect(array.map((hook) => hook.params![0].type)).toEqual(["[Landroid.app.Notification$Action;"]);
    expect(inherited.map((hook) => hook.params![0].type)).toEqual(["android.app.Application$ActivityLifecycleCallbacks"]);
  });

  describe("with types written without their package", () => {
    const resolve = (javaClass: string, method: string, ...types: string[]) => {
      const params = types.map((type) => ({ type: toFridaTypeName(type), direction: "in" as const, settings: DEFAULT_DECODER_SETTINGS }));
      const warnSpy = spyOn(logger, "warn");
      try {
        const hooks = resolveMethodHooks([Java.use(javaClass)], javaHook(method, { javaClass, params })) ?? [];
        return {
          types: hooks.map((hook) => hook.params!.map(({ type }) => type)),
          warnings: warnSpy.mock.calls.map(([message]) => message as string),
        };
      } finally {
        warnSpy.mockRestore();
      }
    };

    it("finds the overload that takes such a class, with the real types of the method", () => {
      expect(resolve("java.lang.StringBuilder", "append", "String").types).toEqual([["java.lang.String"]]);
      expect(resolve("android.content.Intent", "putExtra", "String", "java.lang.String[]").types).toEqual([
        ["java.lang.String", "[Ljava.lang.String;"],
      ]);
      expect(resolve("android.content.Intent", "putExtra", "String", "Bundle").types).toEqual([["java.lang.String", "android.os.Bundle"]]);
      expect(resolve("android.content.ClipData", "addItem", "ClipData.Item").types).toEqual([["android.content.ClipData$Item"]]);
      expect(resolve("java.util.Stack", "addAll", "Collection").types).toEqual([["java.util.Collection"]]);
    });

    it("skips a blocked overload", () => {
      const { types, warnings } = resolve("java.lang.Class", "forName", "String");

      expect(types).toEqual([]);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("Skipping hook for java method 'forName(java.lang.String)' from class 'java.lang.Class':");
    });

    it("skips the hook if the type fits several overloads, and lists them", () => {
      registerTestClass({
        name: "org.owasp.frooky.test.Dates",
        methods: {
          add: [
            { returnType: "void", argumentTypes: ["java.util.Date"], implementation: () => {} },
            { returnType: "void", argumentTypes: ["java.sql.Date"], implementation: () => {} },
          ],
        },
      });

      expect(resolve("org.owasp.frooky.test.Dates", "add", "java.sql.Date").types).toEqual([["java.sql.Date"]]);
      const { types, warnings } = resolve("org.owasp.frooky.test.Dates", "add", "Date");
      expect(types).toEqual([]);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("Skipping overload for method 'add(Date)'. It fits ");
      expect(warnings[0]).toContain("(java.util.Date)");
      expect(warnings[0]).toContain("(java.sql.Date)");
    });
  });

  it("says how to write a param's name if it is declared as a type", () => {
    const warnSpy = spyOn(logger, "warn");
    const warningOf = (...types: string[]) => {
      warnSpy.mockClear();
      const params = types.map((type) => ({ type, direction: "in" as const, settings: DEFAULT_DECODER_SETTINGS }));
      resolveMethodHooks([string()], javaHook("concat", { params }));
      return String(warnSpy.mock.calls[0][0]);
    };
    try {
      expect(warningOf("String", "text")).toBe(
        "Skipping overload for method 'concat(String, text)'. The overload does not exist. If 'text' is the name of the parameter, write 'params: [[String, text]]'.",
      );
      expect(warningOf("[B", "bytes")).toContain(`write 'params: [["byte[]", bytes]]'`);
      expect(warningOf("String", "int")).toContain("does not exist.");
      expect(warningOf("String", "int")).not.toContain("is the name");
      expect(warningOf("int", "Text")).not.toContain("is the name");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("writes types in log messages as in Java, or in the syntax of Frida if set", () => {
    const params = [{ type: "[J", direction: "in" as const, settings: DEFAULT_DECODER_SETTINGS }];
    const warnSpy = spyOn(logger, "warn");
    try {
      resolveMethodHooks([string()], javaHook("indexOf", { params }));
      setFridaTypesInLogs(true);
      resolveMethodHooks([string()], javaHook("indexOf", { params }));
      expect(warnSpy.mock.calls.map(([message]) => message)).toEqual([
        "Skipping overload for method 'indexOf(long[])'. The overload does not exist.",
        "Skipping overload for method 'indexOf([J)'. The overload does not exist.",
      ]);
    } finally {
      setFridaTypesInLogs(false);
      warnSpy.mockRestore();
    }
  });

  it("skips the blocked overloads of a method", () => {
    const javaClass = Java.use("java.lang.Class");
    const hooks = resolveMethodHooks([javaClass], javaHook("forName", { javaClass: "java.lang.Class" }))!;

    const paramTypes = hooks.map((hook) => hook.method.argumentTypes.map((t) => t.className).join(","));
    expect(paramTypes).not.toContain("java.lang.String");
    expect(paramTypes).toContain("java.lang.String,boolean,java.lang.ClassLoader");
    expect(hooks).toHaveLength(javaClass.forName.overloads.length - 1);
  });

  it("names the constructors `$init`", () => {
    const stringBuilder = Java.use("java.lang.StringBuilder");
    const hooks = resolveMethodHooks([stringBuilder], javaHook("$init", { javaClass: "java.lang.StringBuilder" }))!;

    expect(hooks).toHaveLength(stringBuilder.$init.overloads.length);
    for (const hook of hooks) expect(hook.methodName).toBe("$init");
  });

  it("skips blocked constructors", () => {
    const warnSpy = spyOn(logger, "warn");
    const params = [{ type: "java.lang.String", direction: "in" as const, settings: DEFAULT_DECODER_SETTINGS }];

    const all = resolveMethodHooks([string()], javaHook("$init"));
    const declared = resolveMethodHooks([string()], javaHook("$init", { params }));
    warnSpy.mockRestore();

    expect(all).toBeNull();
    expect(declared).toBeNull();
  });

  it("returns null if the method doesn't exist in any of the classes", () => {
    expect(resolveMethodHooks([string()], javaHook("doesNotExist"))).toBeNull();
  });

  it("resolves a '*' pattern to every overload of each matching method", () => {
    const hooks = resolveMethodHooks([string()], javaHook("*ndexOf"))!;

    expect([...new Set(hooks.map((hook) => hook.methodName))].sort()).toEqual(["indexOf", "lastIndexOf"]);
    expect(hooks).toHaveLength(string().indexOf.overloads.length + string().lastIndexOf.overloads.length);
  });

  it("resolves the declared overload of the methods a '*' pattern matches, without warning about the others", () => {
    const warnSpy = spyOn(logger, "warn");
    const params = [{ type: "int", direction: "in" as const, settings: DEFAULT_DECODER_SETTINGS }];

    const hooks = resolveMethodHooks([string()], javaHook("*", { params }))!;
    const warnCount = warnSpy.mock.calls.length;
    warnSpy.mockRestore();

    expect(hooks.map((hook) => hook.methodName)).toContain("indexOf");
    expect(hooks.map((hook) => hook.methodName)).toContain("charAt");
    expect(warnCount).toBe(0);
  });

  it("matches a '*' pattern only against the methods the class declares itself", () => {
    expect(resolveMethodHooks([string()], javaHook("wait*"))).toBeNull();
    expect(resolveMethodHooks([string()], javaHook("*"))!.map((hook) => hook.methodName)).not.toContain("$init");
  });

  describe("a method the class inherits", () => {
    const use = (name: string) => Java.use(name);
    const declaration = (javaClass: string, method: string) => javaHook(method, { javaClass });

    it("is resolved as the method of the declaring class, to be recorded for instances of the hooked class only", () => {
      const infoSpy = spyOn(logger, "info");
      const hooks = resolveMethodHooks([use("java.util.Stack")], declaration("java.util.Stack", "addElement"))!;
      const messages = infoSpy.mock.calls.map(([message]) => message as string);
      infoSpy.mockRestore();

      expect(hooks).toHaveLength(1);
      expect(hooks[0].method.holder.$className).toBe("java.util.Vector");
      expect(hooks[0].inheritedBy!.$className).toBe("java.util.Stack");
      // the constants of `decoder: constant` are those of the hooked class
      expect(hooks[0].params![0].declaringClass).toBe("java.util.Stack");
      expect(messages).toContain(
        "'java.util.Stack' inherits 'addElement' from 'java.util.Vector'. Only the calls on instances of 'java.util.Stack' are recorded.",
      );
    });

    it("is resolved with its declared overload", () => {
      const params = [{ type: "java.lang.Object", name: "element", direction: "in" as const, settings: DEFAULT_DECODER_SETTINGS }];

      const hooks = resolveMethodHooks([use("java.util.Stack")], { ...declaration("java.util.Stack", "addElement"), params })!;

      expect(hooks).toHaveLength(1);
      expect(hooks[0].inheritedBy!.$className).toBe("java.util.Stack");
      expect(hooks[0].params![0]).toEqual({ ...params[0], declaringClass: "java.util.Stack" });
    });

    it("has no `inheritedBy` if the class declares or overrides the method", () => {
      const declared = resolveMethodHooks([use("java.util.Stack")], declaration("java.util.Stack", "push"))!;
      const overridden = resolveMethodHooks([use("java.util.LinkedHashMap")], declaration("java.util.LinkedHashMap", "get"))!;

      expect(declared[0].inheritedBy).toBeUndefined();
      expect(overridden[0].inheritedBy).toBeUndefined();
      expect(overridden[0].method.holder.$className).toBe("java.util.LinkedHashMap");
    });

    it("is hooked once if a class pattern matches the declaring class too", () => {
      const hooks = resolveMethodHooks([use("java.util.Vector"), use("java.util.Stack")], declaration("java.util.*", "addElement"))!;

      expect(hooks).toHaveLength(1);
      expect(hooks[0].method.holder.$className).toBe("java.util.Vector");
      expect(hooks[0].inheritedBy).toBeUndefined();
    });

    it("is skipped if the method of the declaring class is blocked", () => {
      const warnSpy = spyOn(logger, "warn");
      const hooks = resolveMethodHooks([use("java.util.Stack")], declaration("java.util.Stack", "getClass"));
      const messages = warnSpy.mock.calls.map(([message]) => message as string);
      warnSpy.mockRestore();

      expect(hooks).toBeNull();
      expect(messages).toHaveLength(1);
      expect(messages[0]).toContain("Skipping hook for java method 'getClass' from class 'java.lang.Object':");
    });

    it("skips a static method, whose calls can't be told apart by an instance, naming the class to hook", () => {
      const warnSpy = spyOn(logger, "warn");
      const hooks = resolveMethodHooks([use("android.os.HandlerThread")], declaration("android.os.HandlerThread", "currentThread"));
      const messages = warnSpy.mock.calls.map(([message]) => message as string);
      warnSpy.mockRestore();

      expect(hooks).toBeNull();
      expect(messages).toEqual([
        "Skipping hook for 'currentThread'. 'android.os.HandlerThread' inherits this static method from 'java.lang.Thread': hook it there with 'javaClass: java.lang.Thread'.",
      ]);
    });

    it("finds a declared overload that only a superclass has, next to the overloads of the class", () => {
      // BufferedInputStream declares read() and read(byte[], int, int), FilterInputStream read(byte[])
      const read = (...types: string[]) => ({
        ...declaration("java.io.BufferedInputStream", "read"),
        params: types.map((type) => ({ type, direction: "in" as const, settings: DEFAULT_DECODER_SETTINGS })),
      });
      const warnSpy = spyOn(logger, "warn");

      const hooks = [read("[B"), read("[B", "int", "int"), read("java.lang.String")].flatMap(
        (hook) => resolveMethodHooks([use("java.io.BufferedInputStream")], hook) ?? [],
      );
      const messages = warnSpy.mock.calls.map(([message]) => message as string);
      warnSpy.mockRestore();

      expect(
        hooks.map((resolved) => [resolved.method.holder.$className, resolved.inheritedBy?.$className, resolved.method.argumentTypes.length]),
      ).toEqual([
        ["java.io.FilterInputStream", "java.io.BufferedInputStream", 1],
        ["java.io.BufferedInputStream", undefined, 3],
      ]);
      expect(hooks[0].params![0].declaringClass).toBe("java.io.BufferedInputStream");
      expect(messages).toEqual(["Skipping overload for method 'read(java.lang.String)'. The overload does not exist."]);
    });
  });
});
