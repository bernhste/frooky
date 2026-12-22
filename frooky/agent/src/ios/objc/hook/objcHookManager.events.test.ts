import ObjC from "frida-objc-bridge";
import type { AgentContext } from "../../../shared/hook/agentContext";
import { moduleRegistry } from "../../../gum/moduleRegistry";
import { DEFAULT_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../../../shared/defaultValues";
import { filteredCallCount } from "../../../shared/hook/hook";
import type { ObjcHookDeclaration } from "../../../shared/hook/hookDeclaration";
import type { InputParam } from "../../../shared/inputParsing/inputDecodableTypes";
import { normalizeInputParams } from "../../../shared/inputParsing/inputDecodableTypes";
import { logger } from "../../../shared/logger";
import type { PlatformStackTrace } from "../../../shared/platformStackTrace";
import { itWithCModule, untilHooked } from "../../../shared/testSupport";
import type { ObjcHook } from "./objcHook";
import type { ObjcHookEvent } from "./objcHookEvent";
import { ObjcHookManager } from "./objcHookManager";
import {
  CLASS_NAME,
  stackTrace,
  nsString,
  TestClass,
  OVERRIDING_NAME,
  OverridingClass,
  InheritingClass,
  doubleBitsAsInt,
  objcHook,
  resultsOf,
  eventsOf,
  instance,
  useTestInstance,
} from "./objcHookTestSupport";

describe("ObjcHookManager", () => {
  useTestInstance();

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

    it("gives an object decoded with `decoder: hashCode` the hashCode of the events about it", async () => {
      const params = normalizeInputParams([["id", "value", { decoder: "hashCode" }]]);
      const events = await eventsOf(objcHook("-echo:", { params }), () => instance.echo_(instance));

      expect(events[0].argsIn).toEqual([{ type: "id", name: "value", value: CLASS_NAME, hashCode: events[0].hashCode }]);
      expect(events[0].hashCode).toBeDefined();
    });

    it("records a class method without hashCode", async () => {
      const events = await eventsOf(objcHook("+version"), () => TestClass.version());

      expect(events[0].methodType).toBe("class");
      expect(events[0].hashCode).toBeUndefined();
      expect(events[0].returnValue!.value).toBe(2);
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
