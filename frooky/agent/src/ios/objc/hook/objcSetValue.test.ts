import ObjC from "frida-objc-bridge";
import { FrookyAgent } from "../../../FrookyAgent";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../../../shared/defaultValues";
import { DecoderSettings } from "../../../shared/frookySettings";
import { ObjcHookDeclaration } from "../../../shared/hook/hookDeclaration";
import { isWaiting, Resolution } from "../../../shared/hook/hookManager";
import { InputParam, normalizeInputParams } from "../../../shared/inputParsing/inputDecodableTypes";
import { logger } from "../../../shared/logger";
import { PlatformStackTrace } from "../../../shared/platformStackTrace";
import { untilHooked } from "../../../shared/testSupport";
import { ObjcHook } from "./objcHook";
import { ObjcHookEvent } from "./objcHookEvent";
import { ObjcHookManager, ObjcHookOptions } from "./objcHookManager";

const CLASS_NAME = "FrookyObjcSetTest";
const stackTrace: PlatformStackTrace = { build: () => ({ javaStackTrace: [], nativeStackTrace: [] }) };
const SWIZZLE: ObjcHookOptions = { mechanism: "swizzle" };

const nsString = (text: string): ObjC.Object => ObjC.classes.NSString.stringWithUTF8String_(Memory.allocUtf8String(text));

// A class of this test only: its methods run nowhere else, so every event belongs to the test.
const TestClass: ObjC.Object =
  ObjC.classes[CLASS_NAME] ??
  ObjC.registerClass({
    name: CLASS_NAME,
    // One method per test: the Interceptor commits a detach only once no thread runs a callback, so hooks of two
    // tests on the same selector would overlap.
    methods: Object.fromEntries([
      ...["echoInt", "echoIntReturn", "echoIntSwizzled", "echoIntReturnSwizzled", "echoIntBad"].map((name) => [
        `- ${name}:`,
        { retType: "int", argTypes: ["int"], implementation: (value: number) => value },
      ]),
      ["- echoCString:", { retType: "int", argTypes: ["pointer"], implementation: (text: NativePointer) => text.readUtf8String()!.length }],
      ["- echoBool:", { retType: "bool", argTypes: ["bool"], implementation: (value: number) => value }],
      ["- echoDouble:", { retType: "double", argTypes: ["double"], implementation: (value: number) => value }],
      ...["echoString", "echoArray", "echoDict", "echoData", "echoNil", "echoStringSwizzled"].map((name) => [
        `- ${name}:`,
        { retType: "object", argTypes: ["object"], implementation: (value: ObjC.Object) => value },
      ]),
    ]),
  });

async function resultsOf<T>(resolutions: Resolution<T>[]): Promise<T[]> {
  return Promise.all(
    resolutions.map(async (resolution) => {
      const result = await resolution;
      if (isWaiting(result)) throw new Error("expected a result, not a hook that waits for its class");
      return result;
    }),
  );
}

function objcHook(method: string, overrides: Partial<ObjcHookDeclaration> = {}): ObjcHookDeclaration {
  return { objcClass: CLASS_NAME, method, hookSettings: DEFAULT_HOOK_SETTINGS, decoderSettings: DEFAULT_BASE_DECODER_SETTINGS, ...overrides };
}

const params = (inputs: InputParam[]) => ({ params: normalizeInputParams(inputs) });
const returns = (settings: Partial<DecoderSettings>) => ({ returns: { ...DEFAULT_DECODER_SETTINGS, ...settings } });

// Installs the hooks, calls `call` until one fires, and returns the events and the results of the calls.
async function withHooks<T>(
  declaration: ObjcHookDeclaration,
  call: () => T,
  options?: ObjcHookOptions,
): Promise<{ events: ObjcHookEvent[]; result: T }> {
  const events: ObjcHookEvent[] = [];
  const agent = { addEventToLog: (event: ObjcHookEvent) => events.push(event) } as unknown as FrookyAgent;
  const manager = new ObjcHookManager(stackTrace, agent, options);
  const hooks = (await resultsOf(await manager.resolveHooks([declaration]))).flat() as ObjcHook[];
  expect(manager.registerHooks(hooks)).toBe(hooks.length);
  let result!: T;
  try {
    await untilHooked(
      () => {
        result = call();
      },
      () => events.length > 0,
    );
  } finally {
    manager.unregisterHooks(hooks);
  }
  return { events, result };
}

describe("ObjcHookManager with 'set'", () => {
  let instance: ObjC.Object;

  beforeAll(() => {
    instance = TestClass.alloc().init();
  });

  afterAll(() => {
    instance.release();
  });

  it("sets an int argument, so the method returns it", async () => {
    const { events, result } = await withHooks(objcHook("-echoInt:", params([["int", "value", { set: 7 }]])), () => instance.echoInt_(42));
    expect(result).toBe(7);
    expect(events[0].argsIn).toEqual([{ type: "int", name: "value", originalValue: 42, setValue: 7 }]);
  });

  it("sets a BOOL argument", async () => {
    const { result } = await withHooks(objcHook("-echoBool:", params([["BOOL", "value", { set: false }]])), () => instance.echoBool_(1));
    expect(result).toBe(false);
  });

  it("sets a double argument", async () => {
    const { result } = await withHooks(objcHook("-echoDouble:", params([["double", "value", { set: 0.5 }]])), () => instance.echoDouble_(3.25));
    expect(result).toBe(0.5);
  });

  it("sets an NSString argument", async () => {
    const { events, result } = await withHooks(objcHook("-echoString:", params([["id", "value", { set: "patched" }]])), () =>
      instance.echoString_(nsString("original")).toString(),
    );
    expect(result).toBe("patched");
    expect(events[0].argsIn?.[0].originalValue).toEqual({ type: "NSString", value: "original" });
    expect(events[0].argsIn?.[0].setValue).toEqual({ type: "NSString", value: "patched" });
  });

  it("sets an NSArray argument", async () => {
    const { result } = await withHooks(objcHook("-echoArray:", params([["id", "value", { set: ["a", "b"] }]])), () =>
      instance.echoArray_(nsString("original")).count(),
    );
    expect(Number(result)).toBe(2);
  });

  it("sets an NSDictionary argument", async () => {
    const { result } = await withHooks(objcHook("-echoDict:", params([["id", "value", { set: { Host: "example.org" } }]])), () =>
      instance.echoDict_(nsString("original")).objectForKey_(nsString("Host")).toString(),
    );
    expect(result).toBe("example.org");
  });

  it("sets NSData from hex", async () => {
    const { result } = await withHooks(objcHook("-echoData:", params([["id", "value", { set: { hex: "0x0f23" } }]])), () =>
      instance.echoData_(nsString("original")).length(),
    );
    expect(Number(result)).toBe(2);
  });

  it("sets an object argument to nil", async () => {
    const { result } = await withHooks(objcHook("-echoNil:", params([["id", "value", { set: null }]])), () =>
      instance.echoNil_(nsString("original")),
    );
    expect(result).toBeNull();
  });

  it("replaces the return value", async () => {
    const { events, result } = await withHooks(objcHook("-echoIntReturn:", { ...params([["int", "value"]]), ...returns({ set: 99 }) }), () =>
      instance.echoIntReturn_(42),
    );
    expect(result).toBe(99);
    expect(events[0].returnValue).toEqual({ type: "int", originalValue: 42, setValue: 99 });
  });

  it("sets an argument of a swizzled method", async () => {
    const { events, result } = await withHooks(
      objcHook("-echoIntSwizzled:", params([["int", "value", { set: 7 }]])),
      () => instance.echoIntSwizzled_(42),
      SWIZZLE,
    );
    expect(result).toBe(7);
    expect(events[0].argsIn).toEqual([{ type: "int", name: "value", originalValue: 42, setValue: 7 }]);
  });

  it("sets an NSString argument of a swizzled method", async () => {
    const { result } = await withHooks(
      objcHook("-echoStringSwizzled:", params([["id", "value", { set: "patched" }]])),
      () => instance.echoStringSwizzled_(nsString("original")).toString(),
      SWIZZLE,
    );
    expect(result).toBe("patched");
  });

  it("replaces the return value of a swizzled method", async () => {
    const { events, result } = await withHooks(
      objcHook("-echoIntReturnSwizzled:", { ...params([["int", "value"]]), ...returns({ set: 99 }) }),
      () => instance.echoIntReturnSwizzled_(42),
      SWIZZLE,
    );
    expect(result).toBe(99);
    expect(events[0].returnValue).toEqual({ type: "int", originalValue: 42, setValue: 99 });
  });

  it("reports a value the type can't take", async () => {
    const warnSpy = spyOn(logger, "warn");
    try {
      const { result } = await withHooks(objcHook("-echoIntBad:", params([["int", "value", { set: "text" }]])), () => instance.echoIntBad_(42));
      expect(result).toBe(42);
      const messages = warnSpy.mock.calls.map(([message]) => String(message));
      expect(messages.some((message) => message.includes("needs a number"))).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("sets text on a C string", async () => {
    const { events, result } = await withHooks(objcHook("-echoCString:", params([["char *", "text", { set: "patched" }]])), () =>
      instance.echoCString_(Memory.allocUtf8String("original")),
    );
    expect(result).toBe(7);
    expect(events[0].argsIn?.[0].setValue).toBe("patched");
  });
});
