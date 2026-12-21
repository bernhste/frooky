import ObjC from "frida-objc-bridge";
import { AgentContext } from "../../../shared/hook/agentContext";
import { moduleRegistry } from "../../../gum/moduleRegistry";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../../../shared/defaultValues";
import { filteredCallCount } from "../../../shared/hook/hook";
import { ObjcHookDeclaration } from "../../../shared/hook/hookDeclaration";
import { isWaiting, LaterHooks, Resolution } from "../../../shared/hook/hookManager";
import { InputParam, normalizeInputParams } from "../../../shared/inputParsing/inputDecodableTypes";
import { logger } from "../../../shared/logger";
import { PlatformStackTrace } from "../../../shared/platformStackTrace";
import { itWithCModule, untilHooked } from "../../../shared/testSupport";
import { compileNamePattern } from "../../../shared/namePattern";
import { sleepMilliseconds } from "../../../shared/utils";
import { ObjcHook } from "./objcHook";
import { ObjcHookEvent } from "./objcHookEvent";
import { loadedClassesMatching, ObjcHookManager, ObjcHookOptions } from "./objcHookManager";
import { unloadedFramework, within } from "../../testModules";

const CLASS_NAME = "FrookyObjcHookManagerTest";
// swizzles every method that can be, also where the Interceptor works, e.g. in the iOS Simulator
const SWIZZLE: ObjcHookOptions = { mechanism: "swizzle" };
const stackTrace: PlatformStackTrace = { build: () => ({ javaStackTrace: [], nativeStackTrace: [] }) };

const nsString = (text: string): ObjC.Object => ObjC.classes.NSString.stringWithUTF8String_(Memory.allocUtf8String(text));

// A class of this test only, registered once per process: its methods run nowhere else, so every event is the test's
const TestClass: ObjC.Object =
  ObjC.classes[CLASS_NAME] ??
  ObjC.registerClass({
    name: CLASS_NAME,
    methods: {
      "- add:to:": { retType: "int", argTypes: ["int", "int"], implementation: (a: number, b: number) => a + b },
      // a double argument and return value, which take FP registers
      "- scale:": { retType: "double", argTypes: ["double"], implementation: (value: number) => value * 2 },
      "- echo:": { retType: "object", argTypes: ["object"], implementation: (value: ObjC.Object) => value },
      // an `id *` out parameter, like `NSError **`
      "- fill:": {
        types: "B24@0:8^@16",
        implementation: (out: NativePointer) => {
          out.writePointer(nsString("filled").handle);
          return true;
        },
      },
      "+ version": { retType: "int", argTypes: [], implementation: () => 2 },
    },
  });

// subclasses of TestClass: one implements -add:to: itself, one inherits it
const OVERRIDING_NAME = `${CLASS_NAME}Overriding`;
const INHERITING_NAME = `${CLASS_NAME}Inheriting`;
const OverridingClass: ObjC.Object =
  ObjC.classes[OVERRIDING_NAME] ??
  ObjC.registerClass({
    name: OVERRIDING_NAME,
    super: TestClass,
    methods: { "- add:to:": { retType: "int", argTypes: ["int", "int"], implementation: (a: number, b: number) => a + b + 100 } },
  });
const InheritingClass: ObjC.Object = ObjC.classes[INHERITING_NAME] ?? ObjC.registerClass({ name: INHERITING_NAME, super: TestClass });

// a class whose -first:, -second: and +third: share one implementation, as a release build folds methods of the same
// machine code into one; -other: has its own
const FOLDED_NAME = `${CLASS_NAME}Folded`;
const FoldedClass: ObjC.Object = ObjC.classes[FOLDED_NAME] ?? registerFoldedClass();

function registerFoldedClass(): ObjC.Object {
  const folded = ObjC.registerClass({
    name: FOLDED_NAME,
    methods: {
      "- first:": { retType: "object", argTypes: ["object"], implementation: (value: ObjC.Object) => value },
      "- other:": { retType: "object", argTypes: ["object"], implementation: (value: ObjC.Object) => value },
    },
  });
  const first = folded["- first:"];
  const types = Memory.allocUtf8String(first.types);
  const add = (cls: NativePointer, selector: string) => ObjC.api.class_addMethod(cls, ObjC.selector(selector), first.implementation, types);
  add(folded.handle, "second:");
  add(ObjC.api.object_getClass(folded.handle), "third:");
  return folded;
}

// `value` declared as `int`: the low 32 bits of its IEEE 754 bits, as the int decoder reads the FP register
function doubleBitsAsInt(value: number): number {
  const bits = Memory.alloc(8);
  bits.writeDouble(value);
  return bits.readS32();
}

// the warnings resolveHooks() logs while it resolves `declarations`, and its hooks
async function resolveWithWarnings(manager: ObjcHookManager, declarations: ObjcHookDeclaration[]): Promise<[ObjcHook[], string[]]> {
  const warnSpy = spyOn(logger, "warn");
  try {
    const [hooks] = await resultsOf(await manager.resolveHooks(declarations));
    return [hooks!, warnSpy.mock.calls.map(([message]) => message as string)];
  } finally {
    warnSpy.mockRestore();
  }
}

function objcHook(method: string, overrides: Partial<ObjcHookDeclaration> = {}): ObjcHookDeclaration {
  return { objcClass: CLASS_NAME, method, hookSettings: DEFAULT_HOOK_SETTINGS, decoderSettings: DEFAULT_BASE_DECODER_SETTINGS, ...overrides };
}

async function resultsOf<T>(resolutions: Resolution<T>[]): Promise<T[]> {
  return Promise.all(
    resolutions.map(async (resolution) => {
      const result = await resolution;
      if (isWaiting(result)) throw new Error("expected a result, not a hook that waits for its class");
      return result;
    }),
  );
}

// Interceptor changes are only committed once no thread runs a JS callback, so call until the hook fires
// Resolves and installs the hooks of `declarations`, calls `call` until one fires, and returns the events
async function eventsOf(declarations: ObjcHookDeclaration | ObjcHookDeclaration[], call: () => void): Promise<ObjcHookEvent[]> {
  const events: ObjcHookEvent[] = [];
  const agent = { addEventToLog: (event: ObjcHookEvent) => events.push(event) } as unknown as AgentContext;
  const manager = new ObjcHookManager(stackTrace, agent);
  const resolved = await resultsOf(await manager.resolveHooks([declarations].flat()));
  expect(resolved).not.toContain(null);
  const hooks = resolved.flat() as ObjcHook[];
  // registerHooks() logs why a hook failed to install
  const warnSpy = spyOn(logger, "warn");
  const installed = manager.registerHooks(hooks);
  const warnings = warnSpy.mock.calls.map(([message]) => message as string);
  warnSpy.mockRestore();
  expect(warnings).toEqual([]);
  expect(installed).toBe(hooks.length);
  try {
    await untilHooked(call, () => events.length > 0);
  } finally {
    manager.unregisterHooks(hooks);
  }
  return events;
}

describe("ObjcHookManager", () => {
  let instance: ObjC.Object;

  beforeAll(() => {
    instance = TestClass.alloc().init();
  });

  afterAll(() => {
    instance.release();
  });

  it("builds no stack trace for a call that the argFilter drops", async () => {
    const build = fn(() => ({ javaStackTrace: [], nativeStackTrace: [] }));
    const manager = new ObjcHookManager({ build } as unknown as PlatformStackTrace, {} as AgentContext);
    const [hook] = (
      await resultsOf(
        await manager.resolveHooks([
          objcHook("-add:to:", {
            hookSettings: { ...DEFAULT_HOOK_SETTINGS, nativeStackTrace: true },
            params: normalizeInputParams([
              ["int", "a"],
              ["int", "b", { argFilter: { equals: 7 } }],
            ]),
          }),
        ]),
      )
    ).flat() as ObjcHook[];
    expect(manager.registerHooks([hook])).toBe(1);
    try {
      await untilHooked(
        () => instance.add_to_(2, 3),
        () => filteredCallCount(hook) > 0,
      );
      expect(build).not.toHaveBeenCalled();
    } finally {
      manager.unregisterHooks([hook]);
    }
  });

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

  describe("prepareDetach()", () => {
    // a method of Foundation, in the dyld shared cache, swizzled as the tests force it
    const systemHook = objcHook("+stringWithUTF8String:", { objcClass: "NSString" });
    // the address the method points to, and that of its original implementation, which the bridge gives as a NativeFunction
    const implementationOf = (hook: ObjcHook): string => ObjC.api.method_getImplementation(hook.methodHandle!).strip().toString();
    const originalOf = (hook: ObjcHook): string => hook.address.strip().toString();

    it("points a swizzled system method at its original implementation again", async () => {
      const events: ObjcHookEvent[] = [];
      const manager = new ObjcHookManager(
        stackTrace,
        { addEventToLog: (event: ObjcHookEvent) => events.push(event) } as unknown as AgentContext,
        SWIZZLE,
      );
      const [hooks] = await resultsOf(await manager.resolveHooks([systemHook]));
      const hook = hooks![0];
      expect(manager.registerHooks(hooks!)).toBe(1);
      expect(implementationOf(hook)).not.toBe(originalOf(hook));
      await untilHooked(
        () => nsString("swizzled"),
        () => events.length > 0,
      );

      await manager.prepareDetach();

      expect(implementationOf(hook)).toBe(originalOf(hook));
      const recorded = events.length;
      nsString("restored");
      expect(events).toHaveLength(recorded);
      manager.unregisterHooks(hooks!);
      expect(implementationOf(hook)).toBe(originalOf(hook));
    });

    it("swizzles no method afterwards", async () => {
      const manager = new ObjcHookManager(stackTrace, {} as AgentContext, SWIZZLE);
      const [hooks] = await resultsOf(await manager.resolveHooks([systemHook]));
      await manager.prepareDetach();
      const warnSpy = spyOn(logger, "warn");

      const installed = manager.registerHooks(hooks!);
      const messages = warnSpy.mock.calls.map(([message]) => message as string);
      warnSpy.mockRestore();

      expect(installed).toBe(0);
      expect(messages).toEqual(["Failed to hook +[NSString stringWithUTF8String:]: Error: frooky is detaching"]);
      expect(implementationOf(hooks![0])).toBe(originalOf(hooks![0]));
    });

    it("skips a hook whose slice names no parameter, warns once and installs the others", async () => {
      const manager = new ObjcHookManager(stackTrace, {} as AgentContext);
      const [[invalid], [valid]] = (await resultsOf(
        await manager.resolveHooks([
          objcHook("+stringWithUTF8String:", {
            objcClass: "NSString",
            params: normalizeInputParams([["const char *", "bytes", { slice: { length: "nope" } }]], DEFAULT_DECODER_SETTINGS),
          }),
          objcHook("+version"),
        ]),
      )) as ObjcHook[][];
      const warnSpy = spyOn(logger, "warn");
      try {
        expect(manager.registerHooks([invalid, valid])).toBe(1);
        expect(manager.registerHooks([invalid, valid])).toBe(1);
        expect(warnSpy.mock.calls.map(([message]) => message)).toEqual([
          "Failed to hook +[NSString stringWithUTF8String:]: Error: 'slice.length: nope' of param 'bytes' names no parameter of the hook",
        ]);
        expect(manager.describeInstalledHook(invalid)).toBeUndefined();
        expect(manager.describeInstalledHook(valid)).toBe(`+[${CLASS_NAME} version]`);
      } finally {
        warnSpy.mockRestore();
        manager.unregisterHooks([invalid, valid]);
      }
    });
  });

  // a method of Foundation, in the dyld shared cache, with a double argument, swizzled as the test forces it
  describe("a swizzled method", () => {
    const VALUE = 0.1;
    const implementationOf = (hook: ObjcHook): string => ObjC.api.method_getImplementation(hook.methodHandle!).strip().toString();

    it("calls the original implementation with the type encoding's signature when params declare another type", async () => {
      const events: ObjcHookEvent[] = [];
      const manager = new ObjcHookManager(
        stackTrace,
        { addEventToLog: (event: ObjcHookEvent) => events.push(event) } as unknown as AgentContext,
        SWIZZLE,
      );
      const params = normalizeInputParams([["int", "value"]], DEFAULT_DECODER_SETTINGS);
      const [hooks, messages] = await resolveWithWarnings(manager, [objcHook("+numberWithDouble:", { objcClass: "NSNumber", params })]);
      const hook = hooks.find((h) => h.objcClass === "NSNumber")!;
      expect([hook.encodedArgTypes, messages.filter((message) => message.startsWith("Param 1"))]).toEqual([
        ["double"],
        [
          `Param 1 'value' of +[NSNumber numberWithDouble:] is declared as 'int', but the method takes 'double', which is passed in a floating-point register: frooky reads it from there and decodes it as 'int'`,
        ],
      ]);
      expect(manager.registerHooks([hook])).toBe(1);
      const results: number[] = [];
      // other threads of the app may call it too, so wait for the event of the test's value
      const ownEvent = () => events.find((event) => event.argsIn?.[0]?.value === doubleBitsAsInt(VALUE));
      try {
        expect(implementationOf(hook)).not.toBe(hook.address.strip().toString());
        await untilHooked(
          () => results.push(ObjC.classes.NSNumber.numberWithDouble_(VALUE).doubleValue()),
          () => ownEvent() !== undefined,
        );
      } finally {
        manager.unregisterHooks([hook]);
      }

      expect(results.length).toBeGreaterThan(0);
      for (const result of results) expect(result).toBe(VALUE);
      expect(ownEvent()!.returnValue!.value).toEqual({ type: "NSNumber", value: VALUE });
      expect(implementationOf(hook)).toBe(hook.address.strip().toString());
    });

    // Methods of Foundation with an NSRange, which other threads may call too.
    const SWIZZLED_CALLS: { method: string; call: () => unknown; result: unknown; args: unknown[] }[] = [
      {
        method: "-stringByReplacingCharactersInRange:withString:",
        call: () => nsString("password=hunter2").stringByReplacingCharactersInRange_withString_([9, 7], nsString("*******")).toString(),
        result: "password=*******",
        args: [
          { location: "9", length: "7" },
          { type: "NSString", value: "*******" },
        ],
      },
      {
        method: "-rangeOfString:",
        call: () => nsString("user=admin;token=abc").rangeOfString_(nsString("token=")).map(Number),
        result: [11, 6],
        args: [{ type: "NSString", value: "token=" }],
      },
    ];
    for (const { method, call, result, args } of SWIZZLED_CALLS) {
      it(`passes the struct of ${method} on and decodes its arguments`, async () => {
        const events: ObjcHookEvent[] = [];
        const agent = { addEventToLog: (event: ObjcHookEvent) => events.push(event) } as unknown as AgentContext;
        const manager = new ObjcHookManager(stackTrace, agent, SWIZZLE);
        const [hooks] = await resolveWithWarnings(manager, [objcHook(method, { objcClass: "NSString" })]);
        expect(manager.registerHooks(hooks)).toBe(1);
        const results: unknown[] = [];
        const argsOf = (event: ObjcHookEvent) => JSON.stringify(event.argsIn!.map((arg) => arg.value));
        try {
          expect(implementationOf(hooks[0])).not.toBe(hooks[0].address.strip().toString());
          await untilHooked(
            () => results.push(call()),
            () => events.some((event) => argsOf(event) === JSON.stringify(args)),
          );
        } finally {
          manager.unregisterHooks(hooks);
        }

        for (const value of results) expect(value).toEqual(result);
      });
    }

    it("doesn't claim to hook a method of iOS without a jailbreak if it can't pass its types on", async () => {
      const manager = new ObjcHookManager(stackTrace, {} as AgentContext, { codeSigningPolicy: "required" });
      const [[hook]] = await resolveWithWarnings(manager, [objcHook("-rangeOfString:", { objcClass: "NSString" })]);
      const warnSpy = spyOn(logger, "warn");
      try {
        expect(manager.registerHooks([{ ...hook, structCallTypes: undefined }])).toBe(0);
        expect(String(warnSpy.mock.calls[0][0])).toMatch(/^Failed to hook -\[NSString rangeOfString:\]: .*without a jailbreak/);
      } finally {
        warnSpy.mockRestore();
      }
    });
  });

  describe("hook mechanism", () => {
    const implementationOf = (hook: ObjcHook): string => ObjC.api.method_getImplementation(hook.methodHandle!).strip().toString();
    const originalOf = (hook: ObjcHook): string => hook.address.strip().toString();

    // Installs `declarations` with `options`, calls `call` until a hook fires, and returns, for each hook, whether its
    // method was swizzled while installed, and the debug messages the install logged
    async function install(
      options: ObjcHookOptions,
      declarations: ObjcHookDeclaration[],
      call: () => void,
    ): Promise<{ swizzled: boolean[]; debug: string[]; events: ObjcHookEvent[] }> {
      const events: ObjcHookEvent[] = [];
      const manager = new ObjcHookManager(
        stackTrace,
        { addEventToLog: (event: ObjcHookEvent) => events.push(event) } as unknown as AgentContext,
        options,
      );
      const hooks = (await resultsOf(await manager.resolveHooks(declarations))).flat() as ObjcHook[];
      const debugSpy = spyOn(logger, "debug");
      const installed = manager.registerHooks(hooks);
      const debug = debugSpy.mock.calls.map(([message]) => message as string);
      debugSpy.mockRestore();
      expect(installed).toBe(hooks.length);
      try {
        const swizzled = hooks.map((hook) => implementationOf(hook) !== originalOf(hook));
        await untilHooked(call, () => events.length > 0);
        return { swizzled, debug, events };
      } finally {
        manager.unregisterHooks(hooks);
        for (const hook of hooks) expect(implementationOf(hook)).toBe(originalOf(hook));
      }
    }

    itWithCModule("hooks a method with the Interceptor where it can patch the implementation", async () => {
      const { swizzled, debug, events } = await install({}, [objcHook("-add:to:")], () => instance.add_to_(2, 3));

      expect(swizzled).toEqual([false]);
      expect(debug).toEqual([`-[${CLASS_NAME} add:to:]: hooked with the Interceptor`]);
      expect(events[0].returnValue!.value).toBe(5);
    });

    // frida-test attaches through frida-server, on a jailbroken device or in the Simulator, where the Interceptor
    // patches the dyld shared cache
    itWithCModule("hooks a method of Foundation with the Interceptor where it can patch the implementation", async () => {
      const { swizzled, debug } = await install({}, [objcHook("+stringWithUTF8String:", { objcClass: "NSString" })], () => nsString("interceptor"));

      expect(swizzled).toEqual([false]);
      expect(debug).toEqual(["+[NSString stringWithUTF8String:]: hooked with the Interceptor"]);
    });

    it("swizzles every method when code signing is required", async () => {
      const { swizzled, debug, events } = await install({ codeSigningPolicy: "required" }, [objcHook("-add:to:")], () => instance.add_to_(2, 3));

      expect(swizzled).toEqual([true]);
      expect(debug).toEqual([`-[${CLASS_NAME} add:to:]: swizzled, as code signing is required, where the Interceptor is unavailable`]);
      expect(events[0].returnValue!.value).toBe(5);
    });

    it("swizzles a method when the Interceptor fails, and the module's other methods without trying it again", async () => {
      const attached: string[] = [];
      const attach = (address: NativePointer): InvocationListener => {
        attached.push(address.strip().toString());
        throw new Error("unable to intercept function");
      };
      const declarations = [objcHook("+stringWithUTF8String:", { objcClass: "NSString" }), objcHook("+stringWithString:", { objcClass: "NSString" })];

      const { swizzled, debug } = await install({ codeSigningPolicy: "optional", attach }, declarations, () =>
        ObjC.classes.NSString.stringWithString_(nsString("fallback")),
      );

      const modules = [ObjC.classes.NSString["+ stringWithUTF8String:"], ObjC.classes.NSString["+ stringWithString:"]].map(
        (method: ObjC.ObjectMethod) => moduleRegistry.findByAddress(method.implementation.strip())?.name,
      );
      expect(modules[1]).toBe(modules[0]);
      expect(swizzled).toEqual([true, true]);
      expect(attached).toHaveLength(1);
      expect(debug).toEqual([
        "+[NSString stringWithUTF8String:]: swizzled, as the Interceptor can't patch its implementation: unable to intercept function",
        `+[NSString stringWithString:]: swizzled, as the Interceptor failed to patch an implementation in ${modules[0]}`,
      ]);
    });

    it("swizzles every method that can be swizzled when swizzling is forced", async () => {
      const { swizzled, debug, events } = await install(SWIZZLE, [objcHook("-add:to:")], () => instance.add_to_(2, 3));

      expect(swizzled).toEqual([true]);
      expect(debug).toEqual([`-[${CLASS_NAME} add:to:]: swizzled, as swizzling is forced`]);
      expect(events[0].returnValue!.value).toBe(5);
    });
  });

  describe("events", () => {
    it("decodes C arguments and the return value of an instance method, with the receiver's hashCode", async () => {
      const events = await eventsOf(objcHook("-add:to:"), () => instance.add_to_(2, 3));

      const event = events[0];
      expect([event.objcClass, event.method, event.methodType]).toEqual([CLASS_NAME, "add:to:", "instance"]);
      expect(event.argsIn!.map((arg) => arg.value)).toEqual([2, 3]);
      expect(event.returnValue!.value).toBe(5);
      expect(event.hashCode).toBeDefined();
    });

    it("records a call once per hook when three hooks with return values hook the method", async () => {
      const events = await eventsOf([objcHook("-add:to:"), objcHook("-add:*"), objcHook("-*:to:")], () => instance.add_to_(2, 3));

      expect(events.map((event) => [event.method, event.returnValue!.value])).toEqual(Array(3).fill(["add:to:", 5]));
    });

    it("reads double arguments and return values from the FP registers", async () => {
      const events = await eventsOf(objcHook("-scale:"), () => instance.scale_(1.5));

      expect(events[0].argsIn!.map((arg) => arg.value)).toEqual([1.5]);
      expect(events[0].returnValue!.value).toBe(3);
    });

    it("reads a double argument declared as int from its FP register and decodes it as int", async () => {
      const params = normalizeInputParams([["int", "value"]], DEFAULT_DECODER_SETTINGS);
      let result: number | undefined;

      const events = await eventsOf(objcHook("-scale:", { params }), () => (result = instance.scale_(0.1)));

      expect(result).toBe(0.2);
      expect(events[0].argsIn!.map((arg) => arg.value)).toEqual([doubleBitsAsInt(0.1)]);
      expect(events[0].returnValue!.value).toBe(0.2);
    });

    it("decodes an id by its runtime class", async () => {
      const events = await eventsOf(objcHook("-echo:"), () => instance.echo_(nsString("Welcome OWASP MASCon")));

      expect(events[0].argsIn![0].value).toEqual({ type: "NSString", value: "Welcome OWASP MASCon" });
      expect(events[0].returnValue!.value).toEqual({ type: "NSString", value: "Welcome OWASP MASCon" });
    });

    it("decodes an out parameter when the method returns", async () => {
      const params = normalizeInputParams([["id *", "result", { direction: "out" }]], DEFAULT_DECODER_SETTINGS);
      const out = Memory.alloc(Process.pointerSize);

      const events = await eventsOf(objcHook("-fill:", { params }), () => {
        out.writePointer(NULL);
        instance.fill_(out);
      });

      expect(events[0].argsIn).toEqual([]);
      expect(events[0].argsOut!.map((arg) => [arg.name, arg.value])).toEqual([["result", { type: "NSString", value: "filled" }]]);
      expect(events[0].returnValue!.value).toBe(true);
    });

    it("records the calls of a subclass with includeSubclasses, by the class that implements the method", async () => {
      const overriding = OverridingClass.alloc().init();
      const inheriting = InheritingClass.alloc().init();
      try {
        const events = await eventsOf(objcHook("-add:to:", { includeSubclasses: true }), () => {
          overriding.add_to_(1, 2);
          inheriting.add_to_(3, 4);
        });

        const calls = events.map((event) => [event.objcClass, event.returnValue?.value]);
        expect(calls).toContainEqual([OVERRIDING_NAME, 103]);
        // the inheriting subclass runs TestClass's implementation
        expect(calls).toContainEqual([CLASS_NAME, 7]);
      } finally {
        overriding.release();
        inheriting.release();
      }
    });

    it("records a class method without hashCode", async () => {
      const events = await eventsOf(objcHook("+version"), () => TestClass.version());

      expect(events[0].methodType).toBe("class");
      expect(events[0].hashCode).toBeUndefined();
      expect(events[0].returnValue!.value).toBe(2);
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

  describe("caller filters", () => {
    // NSInvocation's -invoke sends the message from its framework's code, so that module is the caller of -scale:
    const invokingModule = (): string => moduleRegistry.findByAddress(ObjC.classes.NSInvocation["- invoke"].implementation.strip())!.name;

    function invokeScale(value: number): number {
      const selector = ObjC.selector("scale:");
      const invocation = ObjC.classes.NSInvocation.invocationWithMethodSignature_(instance.methodSignatureForSelector_(selector));
      invocation.setSelector_(selector);
      invocation.setTarget_(instance);
      const arg = Memory.alloc(8);
      arg.writeDouble(value);
      invocation.setArgument_atIndex_(arg, 2);
      invocation.invoke();
      const result = Memory.alloc(8);
      invocation.getReturnValue_(result);
      return result.readDouble();
    }

    // Installs the hooks of `declarations` with Frida's Interceptor and returns the manager, its hooks, the events they
    // record and the debug messages logged since
    async function installFiltered(declarations: ObjcHookDeclaration[]) {
      const events: ObjcHookEvent[] = [];
      const manager = new ObjcHookManager(stackTrace, { addEventToLog: (event: ObjcHookEvent) => events.push(event) } as unknown as AgentContext);
      const hooks = (await resultsOf(await manager.resolveHooks(declarations))).flat() as ObjcHook[];
      const debugSpy = spyOn(logger, "debug");
      const debug = () => debugSpy.mock.calls.map(([message]) => String(message));
      return { manager, hooks, events, debug, restore: () => debugSpy.mockRestore() };
    }

    const filtered = (overrides: Partial<ObjcHookDeclaration["hookSettings"]> = {}) =>
      objcHook("-scale:", { hookSettings: { ...DEFAULT_HOOK_SETTINGS, callerFilter: { equals: invokingModule() }, ...overrides } });
    const valuesOf = (events: ObjcHookEvent[]) => events.map((event) => [event.argsIn!.map((arg) => arg.value), event.returnValue!.value]);

    itWithCModule("checks the callerFilter in native code, with the double argument and return value of the calls from its module", async () => {
      const { manager, hooks, events, debug, restore } = await installFiltered([filtered()]);
      try {
        expect(manager.registerHooks(hooks)).toBe(1);
        expect(debug()).toContain(`Caller filter on -[${CLASS_NAME} scale:]: checked in native code`);
        await untilHooked(
          () => invokeScale(1.5),
          () => events.length > 0,
        );
        events.length = 0;
        const filteredBefore = filteredCallCount(hooks[0]);

        instance.scale_(1.5);
        instance.scale_(1.5);
        expect(invokeScale(2.5)).toBe(5);

        expect(valuesOf(events)).toEqual([[[2.5], 5]]);
        expect(filteredCallCount(hooks[0]) - filteredBefore).toBe(2);
      } finally {
        restore();
        manager.unregisterHooks(hooks);
      }
    });

    itWithCModule("switches to the JS listener while a hook on the same method records stack traces, and back", async () => {
      const { manager, hooks, events, debug, restore } = await installFiltered([filtered(), filtered({ nativeStackTrace: true })]);
      const [plain, tracing] = hooks;
      try {
        expect(manager.registerHooks([plain])).toBe(1);
        expect(manager.registerHooks([tracing])).toBe(1);
        expect(debug()).toContain(`Caller filter on -[${CLASS_NAME} scale:]: checked in JS, as a hook records stack traces`);
        await untilHooked(
          () => invokeScale(1.5),
          () => events.length > 1,
        );

        manager.unregisterHooks([tracing]);
        // once for the first hook, once when the tracing hook is gone
        expect(debug().filter((message) => message === `Caller filter on -[${CLASS_NAME} scale:]: checked in native code`)).toHaveLength(2);
        events.length = 0;
        await untilHooked(
          () => invokeScale(1.5),
          () => events.length > 0,
        );
        expect(valuesOf(events)).toContainEqual([[1.5], 3]);
      } finally {
        restore();
        manager.unregisterHooks(hooks);
      }
    });
  });

  // Swift classes of the target app (tests/target-apps/ios/value-passing) whose `@objc dynamic` methods Swift bridges
  // its String, Data, Array, Dictionary and URL for.
  describe("MastgObjcTest of the target app", () => {
    const appHook = (method: string, params?: InputParam[], objcClass = "MastgObjcTest") =>
      objcHook(method, params ? { objcClass, params: normalizeInputParams(params, DEFAULT_DECODER_SETTINGS) } : { objcClass });

    const valuesOf = (events: ObjcHookEvent[]) => [events[0].argsIn!.map((arg) => arg.value), events[0].returnValue?.value];

    let app: ObjC.Object;

    beforeAll(() => {
      app = ObjC.classes.MastgObjcTest.alloc().init();
    });

    it("decodes the bridged objects of the methods by their declared types, and their return values as id", async () => {
      const dictionary = ObjC.classes.NSMutableDictionary.dictionary();
      dictionary.setObject_forKey_(nsString("admin"), nsString("user"));
      dictionary.setObject_forKey_(
        ObjC.classes.NSDictionary.dictionaryWithObject_forKey_(ObjC.classes.NSNumber.numberWithInt_(3), nsString("max")),
        nsString("limits"),
      );
      const data = ObjC.classes.NSData.dataWithBytes_length_(Memory.allocUtf8String("frooky"), 6);
      const url = ObjC.classes.NSURL.URLWithString_(nsString("https://mas.owasp.org/MASTG/"));
      const array = ObjC.classes.NSArray.arrayWithObject_(nsString("alpha"));
      const number = ObjC.classes.NSNumber.numberWithLongLong_(int64("9007199254740993"));
      const dictionaryValue = {
        user: { type: "NSString", value: "admin" },
        limits: { type: "NSDictionary", value: { max: { type: "NSNumber", value: 3 } } },
      };

      const string = await eventsOf(appHook("-receiveString:", [["NSString *", "value"]]), () =>
        app.receiveString_(nsString("Welcome OWASP MASCon")),
      );
      const bytes = await eventsOf(appHook("-receiveData:", [["NSData *", "value"]]), () => app.receiveData_(data));
      const big = await eventsOf(appHook("-receiveNumber:", [["NSNumber *", "value"]]), () => app.receiveNumber_(number));
      const items = await eventsOf(appHook("-receiveArray:", [["NSArray *", "value"]]), () => app.receiveArray_(array));
      const info = await eventsOf(appHook("-receiveDictionary:", [["NSDictionary *", "value"]]), () => app.receiveDictionary_(dictionary));
      const link = await eventsOf(appHook("-receiveURL:", [["NSURL *", "value"]]), () => app.receiveURL_(url));

      expect([valuesOf(string), valuesOf(bytes), valuesOf(big), valuesOf(items), valuesOf(info), valuesOf(link)]).toEqual([
        [["Welcome OWASP MASCon"], { type: "NSString", value: "Welcome OWASP MASCon" }],
        [["frooky"], { type: "NSData", value: "frooky" }],
        [["9007199254740993"], { type: "NSNumber", value: "9007199254740993" }],
        [[[{ type: "NSString", value: "alpha" }]], { type: "NSArray", value: [{ type: "NSString", value: "alpha" }] }],
        [[dictionaryValue], { type: "NSDictionary", value: dictionaryValue }],
        [["https://mas.owasp.org/MASTG/"], { type: "NSURL", value: "https://mas.owasp.org/MASTG/" }],
      ]);
    });

    it("decodes C values by the types of the type encoding when the hook declares no params", async () => {
      const int = await eventsOf(appHook("-receiveInt:"), () => app.receiveInt_(2147483647));
      const bool = await eventsOf(appHook("-receiveBool:"), () => app.receiveBool_(true));
      const double = await eventsOf(appHook("-receiveDouble:"), () => app.receiveDouble_(3.25));
      const token = await eventsOf(appHook("+makeToken:"), () => ObjC.classes.MastgObjcTest.makeToken_(8));

      expect([valuesOf(int), valuesOf(bool), valuesOf(double), valuesOf(token)]).toEqual([
        [["2147483647"], "2147483647"],
        [[true], true],
        [[3.25], 3.25],
        [["8"], { type: "NSString", value: "tttttttt" }],
      ]);
      expect([int[0].argsIn![0].type, double[0].argsIn![0].type, token[0].methodType]).toEqual(["long long", "double", "class"]);
    });

    it("decodes a struct passed by value and the argument after it", async () => {
      const events = await eventsOf(appHook("-receiveRect:label:"), () =>
        app.receiveRect_label_(
          [
            [1, 2],
            [3, 4],
          ],
          nsString("rect"),
        ),
      );

      expect(events[0].argsIn).toEqual([
        { type: "struct CGRect", value: { origin: { x: 1, y: 2 }, size: { width: 3, height: 4 } } },
        { type: "id", value: { type: "NSString", value: "rect" } },
      ]);
      expect(events[0].returnValue).toEqual({ type: "id", value: { type: "NSString", value: "rect: 3.0x4.0" } });
    });

    it("decodes with decoder: bitmask and base64, and the NSError a method writes into its out parameter", async () => {
      const flags = await eventsOf(
        appHook("-receiveFlags:", [["NSInteger", "flags", { decoder: { bitmask: { READ: 0x1, WRITE: 0x2, SHARE: 0x4 } } }]]),
        () => app.receiveFlags_(5),
      );
      const base64 = await eventsOf(appHook("-receiveBase64:", [["NSString *", "text", { decoder: "base64" }]]), () =>
        app.receiveBase64_(nsString("ZnJvb2t5")),
      );
      const out = Memory.alloc(Process.pointerSize);
      const secret = await eventsOf(appHook("-fillSecret:", [["NSError **", "error", { direction: "out" }]]), () => {
        out.writePointer(NULL);
        app.fillSecret_(out);
      });

      expect([flags[0].argsIn![0].value, base64[0].argsIn![0].value]).toEqual([["READ", "SHARE"], "frooky"]);
      const error = secret[0].argsOut![0].value as { type: string; value: string };
      expect([error.type, error.value.includes("Code=42"), secret[0].returnValue?.value]).toEqual(["NSError", true, false]);
    });

    it("records a subclass's override of a method under the subclass", async () => {
      const child = ObjC.classes.MastgObjcChild.alloc().init();

      const events = await eventsOf(appHook("-receiveString:", [["NSString *", "value"]], "MastgObjcChild"), () =>
        child.receiveString_(nsString("child")),
      );

      expect([events[0].objcClass, ...valuesOf(events)]).toEqual(["MastgObjcChild", ["child"], { type: "NSString", value: "CHILD" }]);
    });
  });

  describe("Apple framework APIs", () => {
    it("decodes NSURL -initWithString: and NSUserDefaults -setObject:forKey:", async () => {
      const urlString = "https://example.org/frooky-objc-unit";
      const defaultsKey = "frookyObjcUnitKey";
      const events = await eventsOf(
        [
          objcHook("-initWithString:", {
            objcClass: "NSURL",
            params: normalizeInputParams([["NSString *", "URLString"]], DEFAULT_DECODER_SETTINGS),
          }),
          objcHook("-setObject:forKey:", { objcClass: "NSUserDefaults" }),
        ],
        () => {
          ObjC.classes.NSURL.alloc().initWithString_(nsString(urlString));
          ObjC.classes.NSUserDefaults.standardUserDefaults().setObject_forKey_(nsString("secret-token"), nsString(defaultsKey));
        },
      );

      const urlEvent = events.find((e) => e.objcClass === "NSURL" && e.argsIn?.[0]?.value === urlString);
      expect(urlEvent?.argsIn?.[0]).toEqual({ type: "NSString *", name: "URLString", value: urlString });
      const defaultsEvent = events.find(
        (e) =>
          e.objcClass === "NSUserDefaults" &&
          Array.isArray(e.argsIn) &&
          (e.argsIn[1]?.value as { value?: string } | undefined)?.value === defaultsKey,
      );
      expect(defaultsEvent?.argsIn?.map((arg) => (arg.value as { value?: string }).value)).toEqual(["secret-token", defaultsKey]);
    });

    it("decodes LAContext -canEvaluatePolicy:error: policy constants and NSError ** out parameter", async () => {
      const events = await eventsOf(
        objcHook("-canEvaluatePolicy:error:", {
          objcClass: "LAContext",
          params: normalizeInputParams(
            [
              ["NSInteger", "policy", { decoder: { constant: { deviceOwnerAuthenticationWithBiometrics: 1, deviceOwnerAuthentication: 2 } } }],
              ["NSError **", "error", { direction: "out" }],
            ],
            DEFAULT_DECODER_SETTINGS,
          ),
        }),
        () => {
          const errPtr = Memory.alloc(Process.pointerSize);
          errPtr.writePointer(NULL);
          ObjC.classes.LAContext.alloc().init().canEvaluatePolicy_error_(1, errPtr);
        },
      );

      expect(events[0].argsIn).toEqual([{ type: "NSInteger", name: "policy", value: "deviceOwnerAuthenticationWithBiometrics" }]);
      expect(events[0].argsOut).toHaveLength(1);
    });
  });
});

export {};
