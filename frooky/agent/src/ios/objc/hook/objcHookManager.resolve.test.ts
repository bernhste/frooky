import ObjC from "frida-objc-bridge";
import type { AgentContext } from "../../../shared/hook/agentContext";
import { DEFAULT_DECODER_SETTINGS } from "../../../shared/defaultValues";
import type { ObjcHookDeclaration } from "../../../shared/hook/hookDeclaration";
import type { LaterHooks } from "../../../shared/hook/hookManager";
import { isWaiting } from "../../../shared/hook/hookManager";
import { normalizeInputParams } from "../../../shared/inputParsing/inputDecodableTypes";
import { logger } from "../../../shared/logger";
import { compileNamePattern } from "../../../shared/namePattern";
import { sleepMilliseconds } from "../../../shared/utils";
import type { ObjcHook } from "./objcHook";
import type { ObjcHookOptions } from "./objcHookManager";
import { loadedClassesMatching, ObjcHookManager } from "./objcHookManager";
import { unloadedFramework, within } from "../../testModules";
import {
  CLASS_NAME,
  SWIZZLE,
  stackTrace,
  TestClass,
  OVERRIDING_NAME,
  OverridingClass,
  FOLDED_NAME,
  FoldedClass,
  resolveWithWarnings,
  objcHook,
  resultsOf,
} from "./objcHookTestSupport";

describe("ObjcHookManager", () => {
  describe("resolveHooks()", () => {
    it("resolves a method by its selector, with the types of its type encoding", async () => {
      const manager = new ObjcHookManager(stackTrace, {} as AgentContext);

      const [hooks] = await resultsOf(await manager.resolveHooks([objcHook("-add:to:")]));

      expect(hooks!).toHaveLength(1);
      const hook: ObjcHook = hooks![0];
      expect([hook.objcClass, hook.selector, hook.methodType]).toEqual([CLASS_NAME, "add:to:", "instance"]);
      expect(hook.params.map((param) => param.type)).toEqual(["int", "int"]);
      expect(hook.returns?.type).toBe("int");
      // the bridge's implementation is a NativeFunction, so compare the addresses
      expect(hook.address.toString()).toBe(TestClass["- add:to:"].implementation.toString());
    });

    it("tells instance and class methods apart by - and +", async () => {
      const manager = new ObjcHookManager(stackTrace, {} as AgentContext);

      const [instanceHooks, classHooks, bothHooks] = await resultsOf(
        await manager.resolveHooks([objcHook("-version"), objcHook("+version"), objcHook("version")]),
      );

      expect(instanceHooks).toBeNull();
      expect(classHooks!.map((hook) => hook.methodType)).toEqual(["class"]);
      expect(bothHooks!.map((hook) => hook.methodType)).toEqual(["class"]);
    });

    it("matches a selector pattern against the methods the class implements", async () => {
      const manager = new ObjcHookManager(stackTrace, {} as AgentContext);

      const [hooks] = await resultsOf(await manager.resolveHooks([objcHook("-*:")]));

      const selectors = hooks!.map((hook) => hook.selector);
      for (const selector of ["add:to:", "scale:", "echo:", "fill:"]) expect(selectors).toContain(selector);
      for (const hook of hooks!) expect(hook.methodType).toBe("instance");
    });

    it("matches a class name pattern against the classes that implement the method", async () => {
      const manager = new ObjcHookManager(stackTrace, {} as AgentContext);

      const [hooks] = await resultsOf(await manager.resolveHooks([objcHook("+stringWithUTF8String:", { objcClass: "NSStrin*" })]));

      expect(hooks!.map((hook) => hook.objcClass)).toEqual(["NSString"]);
    });

    it("skips a method with another number of params than it takes", async () => {
      const manager = new ObjcHookManager(stackTrace, {} as AgentContext);
      const warnSpy = spyOn(logger, "warn");
      const params = normalizeInputParams([["int", "a"]], DEFAULT_DECODER_SETTINGS);

      const [hooks] = await resultsOf(await manager.resolveHooks([objcHook("-add:to:", { params })]));
      const messages = warnSpy.mock.calls.map(([message]) => message as string);
      warnSpy.mockRestore();

      expect(hooks).toBeNull();
      expect(messages[0]).toBe(
        `Skipping hook for '- add:to:' of class '${CLASS_NAME}': 1 param declared, but the method takes 2 (without self and _cmd)`,
      );
    });

    it("keeps the type encoding's types beside declared params and warns about one of another register class", async () => {
      const manager = new ObjcHookManager(stackTrace, {} as AgentContext);
      const params = normalizeInputParams([["int", "value"]], DEFAULT_DECODER_SETTINGS);

      const [hooks, messages] = await resolveWithWarnings(manager, [objcHook("-scale:", { params })]);

      expect([hooks[0].params.map((param) => param.type), hooks[0].encodedArgTypes, hooks[0].encodedReturnType]).toEqual([
        ["int"],
        ["double"],
        "double",
      ]);
      expect(messages).toEqual([
        `Param 1 'value' of -[${CLASS_NAME} scale:] is declared as 'int', but the method takes 'double', which is passed in a floating-point register: frooky reads it from there and decodes it as 'int'`,
      ]);
    });

    it("doesn't warn about a declared type of the same register class", async () => {
      const manager = new ObjcHookManager(stackTrace, {} as AgentContext);
      const params = normalizeInputParams(
        [
          ["long", "a"],
          ["NSInteger", "b"],
        ],
        DEFAULT_DECODER_SETTINGS,
      );

      const [hooks, messages] = await resolveWithWarnings(manager, [objcHook("-add:to:", { params })]);

      expect(hooks.map((hook) => hook.encodedArgTypes)).toEqual([["int", "int"]]);
      // the subclass warning of OverridingClass is the concern of the next test
      expect(messages.filter((message) => message.startsWith("Param"))).toEqual([]);
    });

    it("tells which subclasses implement a hooked method themselves", async () => {
      const manager = new ObjcHookManager(stackTrace, {} as AgentContext);
      const warnSpy = spyOn(logger, "warn");

      const [hooks] = await resultsOf(await manager.resolveHooks([objcHook("-add:to:")]));
      const messages = warnSpy.mock.calls.map(([message]) => message as string);
      warnSpy.mockRestore();

      expect(hooks!.map((hook) => hook.objcClass)).toEqual([CLASS_NAME]);
      expect(messages).toEqual([
        `1 loaded subclass of ${CLASS_NAME} implements -[${CLASS_NAME} add:to:] themselves (${OVERRIDING_NAME}), so their calls aren't recorded: set 'includeSubclasses: true' on the collection to hook them too`,
      ]);
    });

    it("with includeSubclasses, also hooks the subclasses that implement the method themselves", async () => {
      const manager = new ObjcHookManager(stackTrace, {} as AgentContext);
      const warnSpy = spyOn(logger, "warn");

      const [hooks] = await resultsOf(await manager.resolveHooks([objcHook("-add:to:", { includeSubclasses: true })]));
      const messages = warnSpy.mock.calls.map(([message]) => message as string);
      warnSpy.mockRestore();

      expect(hooks!.map((hook) => hook.objcClass).sort()).toEqual([CLASS_NAME, OVERRIDING_NAME]);
      expect(hooks!.find((hook) => hook.objcClass === OVERRIDING_NAME)!.address.toString()).toBe(
        OverridingClass["- add:to:"].implementation.toString(),
      );
      expect(messages).toEqual([]);
    });

    it("tells once which methods of the class share a hooked method's implementation, whose calls the hook records too", async () => {
      const manager = new ObjcHookManager(stackTrace, {} as AgentContext);
      const warnSpy = spyOn(logger, "warn");

      const [one, pattern] = await resultsOf(
        await manager.resolveHooks([objcHook("-first:", { objcClass: FOLDED_NAME }), objcHook("-*:", { objcClass: FOLDED_NAME })]),
      );
      const messages = warnSpy.mock.calls.map(([message]) => message as string);
      warnSpy.mockRestore();

      expect([one!.length, pattern!.map((hook) => hook.selector).sort()]).toEqual([1, ["first:", "other:", "second:"]]);
      expect(FoldedClass["- second:"].implementation.toString()).toBe(FoldedClass["- first:"].implementation.toString());
      // in the order of the class's method lists, which the runtime doesn't fix
      const shared = /^3 methods of \S+ share one implementation \((.+)\), as a release build folds methods of the same machine code into one: (.+)$/;
      const [first, both] = messages.map((message) => message.match(shared));
      expect([first?.[1].split(", ").sort(), first?.[2]]).toEqual([
        ["+third:", "-first:", "-second:"],
        "the hook of -first: records the calls of all of them as its own",
      ]);
      expect([both?.[1].split(", ").sort(), both?.[2].replace(/-first:, -second:|-second:, -first:/, "<hooked>")]).toEqual([
        ["+third:", "-first:", "-second:"],
        "the hooks of <hooked> each record the calls of all of them as their own",
      ]);
      expect(messages).toHaveLength(2);
    });

    it("waits for a class that isn't loaded", async () => {
      const manager = new ObjcHookManager(stackTrace, {} as AgentContext);

      const [resolution] = await manager.resolveHooks([objcHook("-anything", { objcClass: "FrookyClassThatIsNeverLoaded" })]);

      expect(isWaiting(await resolution)).toBeTruthy();
    });

    it("resolves the methods of a class once the framework that has it loads", async () => {
      const framework = unloadedFramework();
      const manager = new ObjcHookManager(stackTrace, {} as AgentContext);

      const [resolution] = await manager.resolveHooks([objcHook("-*", { objcClass: framework.objcClass })]);
      const result = await resolution;
      if (!isWaiting(result)) throw new Error(`expected the hook to wait for ${framework.objcClass}`);
      framework.load();
      const hooks = await within(result.waiting, 5000, `Waiting for ${framework.objcClass}`);

      expect(hooks!.length).toBeGreaterThan(0);
      for (const hook of hooks!) expect(hook).toMatchObject({ objcClass: framework.objcClass, methodType: "instance" });
    });

    it("stops waiting for an unloaded class once its declaration is removed", async () => {
      const framework = unloadedFramework();
      const manager = new ObjcHookManager(stackTrace, {} as AgentContext);
      const registerSpy = spyOn(manager, "registerHooks");
      const cancellations: (() => void)[] = [];
      let removed = false;
      const later: LaterHooks<ObjcHook[]> = {
        wanted: () => !removed,
        installed: () => {},
        onRemoved: (_i, cancel) => cancellations.push(cancel),
      };

      try {
        const [resolution] = await manager.resolveHooks([objcHook("-*", { objcClass: framework.objcClass })], undefined, later);
        const result = await resolution;
        if (!isWaiting(result)) throw new Error(`expected the hook to wait for ${framework.objcClass}`);
        removed = true;
        for (const cancel of cancellations) cancel();
        framework.load();
        await sleepMilliseconds(300);

        expect(registerSpy).not.toHaveBeenCalled();
        expect(await Promise.race([result.waiting.then(() => "settled"), sleepMilliseconds(100).then(() => "pending")])).toBe("pending");
      } finally {
        registerSpy.mockRestore();
      }
    });

    it("matches a class pattern once a framework with a matching class loads", async () => {
      const framework = unloadedFramework((objcClass) => `${objcClass.slice(0, -1)}*`);
      const manager = new ObjcHookManager(stackTrace, {} as AgentContext);

      const [resolution] = await manager.resolveHooks([objcHook("-*", { objcClass: framework.pattern })]);
      const result = await resolution;
      if (!isWaiting(result)) throw new Error(`expected the hook to wait for ${framework.pattern}`);
      framework.load();
      const hooks = await within(result.waiting, 5000, `Waiting for ${framework.pattern}`);

      expect(hooks!.map((hook) => hook.objcClass)).toContain(framework.objcClass);
    });

    it("falls back to a fresh runtime class scan when a module load brings many Objective-C images", () => {
      const matched = loadedClassesMatching(compileNamePattern("NSStrin*"), [], Process.enumerateModules());

      expect([...matched.keys()]).toContain("NSString");
    });
  });

  describe("crashHookLookup()", () => {
    const currentImplementation = (hook: ObjcHook): NativePointer => ObjC.api.method_getImplementation(hook.methodHandle!).strip();

    async function installed(options: ObjcHookOptions, declaration: ObjcHookDeclaration): Promise<{ manager: ObjcHookManager; hooks: ObjcHook[] }> {
      const manager = new ObjcHookManager(stackTrace, {} as AgentContext, options);
      const [hooks] = await resultsOf(await manager.resolveHooks([declaration]));
      expect(manager.registerHooks(hooks!)).toBe(hooks!.length);
      return { manager, hooks: hooks! };
    }

    it("knows the callback a swizzled method points to", async () => {
      const { manager, hooks } = await installed(SWIZZLE, objcHook("-add:to:"));
      const lookup = manager.crashHookLookup();
      const callback = currentImplementation(hooks[0]);
      try {
        expect(callback.toString()).not.toBe(hooks[0].address.strip().toString());
        expect([lookup.isInHookedCode(callback), lookup.describeHookedFunctionAt(callback), lookup.describeHooksInModulesOf([callback])]).toEqual([
          true,
          `-[${CLASS_NAME} add:to:]`,
          [`-[${CLASS_NAME} add:to:]`],
        ]);
      } finally {
        manager.unregisterHooks(hooks);
      }
      expect(lookup.isInHookedCode(callback)).toBe(false);
    });

    it("knows the module of a hooked method's implementation, also when the Interceptor hooks it", async () => {
      const { manager, hooks } = await installed({}, objcHook("+stringWithUTF8String:", { objcClass: "NSString" }));
      const lookup = manager.crashHookLookup();
      const module = Process.getModuleByAddress(hooks[0].address.strip());
      try {
        expect([lookup.isInHookedCode(module.base), lookup.describeHooksInModulesOf([module.base])]).toEqual([
          true,
          ["+[NSString stringWithUTF8String:]"],
        ]);
        expect(lookup.describeHookedFunctionAt(currentImplementation(hooks[0]))).toBe("+[NSString stringWithUTF8String:]");
      } finally {
        manager.unregisterHooks(hooks);
      }
      expect(lookup.isInHookedCode(module.base)).toBe(false);
    });
  });
});
