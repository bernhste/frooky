import ObjC from "frida-objc-bridge";
import type { AgentContext } from "../../../shared/hook/agentContext";
import { moduleRegistry } from "../../../gum/moduleRegistry";
import { DEFAULT_DECODER_SETTINGS } from "../../../shared/defaultValues";
import type { ObjcHookDeclaration } from "../../../shared/hook/hookDeclaration";
import { normalizeInputParams } from "../../../shared/inputParsing/inputDecodableTypes";
import { logger } from "../../../shared/logger";
import { itWithCModule, untilHooked } from "../../../shared/testSupport";
import type { ObjcHook } from "./objcHook";
import type { ObjcHookEvent } from "./objcHookEvent";
import type { ObjcHookOptions } from "./objcHookManager";
import { ObjcHookManager } from "./objcHookManager";
import {
  CLASS_NAME,
  SWIZZLE,
  stackTrace,
  nsString,
  doubleBitsAsInt,
  resolveWithWarnings,
  objcHook,
  resultsOf,
  instance,
  useTestInstance,
} from "./objcHookTestSupport";

describe("ObjcHookManager", () => {
  useTestInstance();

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
});
