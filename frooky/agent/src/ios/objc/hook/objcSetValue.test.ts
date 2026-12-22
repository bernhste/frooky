import ObjC from "frida-objc-bridge";
import type { AgentContext } from "../../../shared/hook/agentContext";
import type { Decoder } from "../../../shared/decoders/baseDecoder";
import type { DecodedValue } from "../../../shared/decoders/decodedValue";
import type { DecoderArgValues } from "../../../shared/decoders/decoderArgs";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../../../shared/defaultValues";
import type { DecoderSettings, SetValue } from "../../../shared/frookySettings";
import type { ObjcHookDeclaration } from "../../../shared/hook/hookDeclaration";
import type { Resolution } from "../../../shared/hook/hookManager";
import { isWaiting } from "../../../shared/hook/hookManager";
import type { InputParam } from "../../../shared/inputParsing/inputDecodableTypes";
import { normalizeInputParams } from "../../../shared/inputParsing/inputDecodableTypes";
import { logger } from "../../../shared/logger";
import type { PlatformStackTrace } from "../../../shared/platformStackTrace";
import { untilHooked } from "../../../shared/testSupport";
import type { ObjcHook } from "./objcHook";
import type { ObjcHookEvent } from "./objcHookEvent";
import type { ObjcSetSource } from "./objcSetValue";
import { objcSetSource } from "./objcSetValue";
import type { ObjcHookOptions } from "./objcHookManager";
import { ObjcHookManager } from "./objcHookManager";

const CLASS_NAME = "FrookyObjcSetTest";
const stackTrace: PlatformStackTrace = { build: () => ({ javaStackTrace: [], nativeStackTrace: [] }) };
const SWIZZLE: ObjcHookOptions = { mechanism: "swizzle" };

const nsString = (text: string): ObjC.Object => ObjC.classes.NSString.stringWithUTF8String_(Memory.allocUtf8String(text));

let stored = 0;

// Changes the array it gets, and returns how many elements it had.
function addTo(array: ObjC.Object): number {
  const count = Number(array.count());
  array.addObject_(nsString("added"));
  return count;
}

// A class of this test only: its methods run nowhere else, so every event belongs to the test.
const TestClass: ObjC.Object =
  ObjC.classes[CLASS_NAME] ??
  ObjC.registerClass({
    name: CLASS_NAME,
    // One method per test: the Interceptor commits a detach only once no thread runs a callback, so hooks of two
    // tests on the same selector would overlap.
    methods: Object.fromEntries([
      ...["echoInt", "echoIntReturn", "echoIntUndecodable", "echoIntSwizzled", "echoIntReturnSwizzled", "echoIntBad"].map((name) => [
        `- ${name}:`,
        { retType: "int", argTypes: ["int"], implementation: (value: number) => value },
      ]),
      ...["echoIntHooks", "echoIntHooksSwizzled"].map((name) => [
        `- ${name}:`,
        { retType: "int", argTypes: ["int"], implementation: (value: number) => value },
      ]),
      ...["store", "storeSwizzled"].map((name) => [
        `- ${name}:`,
        { retType: "void", argTypes: ["int"], implementation: (value: number) => void (stored = value) },
      ]),
      ["- addTo:", { retType: "int", argTypes: ["object"], implementation: (array: ObjC.Object) => addTo(array) }],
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

// Can't decode the value that a test sets.
class FailingObjcHookManager extends ObjcHookManager {
  protected override decodeValue(decoder: Decoder<NativePointer>, value: NativePointer, what: string, args?: DecoderArgValues): DecodedValue {
    if (value.equals(ptr(99))) throw new Error("can't decode 99");
    return super.decodeValue(decoder, value, what, args);
  }
}

// Installs the hooks, calls `call` until one fires, and returns the events and the results of the calls.
async function withHooks<T>(
  declarations: ObjcHookDeclaration | ObjcHookDeclaration[],
  call: () => T,
  options?: ObjcHookOptions,
  Manager = ObjcHookManager,
): Promise<{ events: ObjcHookEvent[]; result: T }> {
  const events: ObjcHookEvent[] = [];
  const agent = { addEventToLog: (event: ObjcHookEvent) => events.push(event) } as unknown as AgentContext;
  const manager = new Manager(stackTrace, agent, options);
  const hooks = (await resultsOf(await manager.resolveHooks([declarations].flat()))).flat() as ObjcHook[];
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
    expect(events[0].argsIn).toEqual([{ type: "int", name: "value", originalValue: 42, value: 7 }]);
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
    expect(events[0].argsIn?.[0].value).toEqual({ type: "NSString", value: "patched" });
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
    expect(events[0].returnValue).toEqual({ type: "int", originalValue: 42, value: 99 });
  });

  it("records the call if it can't decode the new return value", async () => {
    const { events, result } = await withHooks(
      objcHook("- echoIntUndecodable:", returns({ set: 99 })),
      () => instance.echoIntUndecodable_(42) as number,
      undefined,
      FailingObjcHookManager,
    );
    expect(result).toBe(99);
    expect(events[0].returnValue).toEqual({ type: "int", originalValue: 42, value: undefined });
  });

  it("sets an argument of a swizzled method", async () => {
    const { events, result } = await withHooks(
      objcHook("-echoIntSwizzled:", params([["int", "value", { set: 7 }]])),
      () => instance.echoIntSwizzled_(42),
      SWIZZLE,
    );
    expect(result).toBe(7);
    expect(events[0].argsIn).toEqual([{ type: "int", name: "value", originalValue: 42, value: 7 }]);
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
    expect(events[0].returnValue).toEqual({ type: "int", originalValue: 42, value: 99 });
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
    expect(events[0].argsIn?.[0].value).toBe("patched");
  });

  const mechanisms: [string, string, ObjcHookOptions | undefined][] = [
    ["the Interceptor", "", undefined],
    ["a swizzle", "Swizzled", SWIZZLE],
  ];
  for (const [name, suffix, options] of mechanisms) {
    it(`sets an argument of a method that returns nothing, with ${name}`, async () => {
      const { events } = await withHooks(
        objcHook(`-store${suffix}:`, params([["int", "value", { set: 7 }]])),
        () => instance[`store${suffix}_`](42),
        options,
      );
      expect(stored).toBe(7);
      expect(events[0].argsIn).toEqual([{ type: "int", name: "value", originalValue: 42, value: 7 }]);
    });

    it(`shows every hook of a method the values of the caller and of the method, with ${name}`, async () => {
      const method = `-echoIntHooks${suffix}:`;
      const { events, result } = await withHooks(
        [
          objcHook(method, { ...params([["int", "value", { set: 7 }]]), ...returns({ set: 100 }) }),
          objcHook(method, params([["int", "value", { argFilter: { equals: 42 } }]])),
        ],
        () => instance[`echoIntHooks${suffix}_`](42),
        options,
      );
      expect(result).toBe(100);
      expect(events).toHaveLength(2);
      const setting = events.find((event) => event.argsIn?.[0].originalValue !== undefined)!;
      const recording = events.find((event) => event !== setting)!;
      expect(setting.argsIn).toEqual([{ type: "int", name: "value", originalValue: 42, value: 7 }]);
      expect(setting.returnValue).toEqual({ type: "int", originalValue: 7, value: 100 });
      expect(recording.argsIn).toEqual([{ type: "int", name: "value", value: 42 }]);
      expect(recording.returnValue).toEqual({ type: "int", value: 7 });
    });
  }

  it("gives every call an array of its own", async () => {
    const { result } = await withHooks(objcHook("-addTo:", params([["id", "array", { set: ["a", "b"] }]])), () => {
      const array = ObjC.classes.NSMutableArray.array();
      return [instance.addTo_(array), instance.addTo_(array)];
    });
    expect(result).toEqual([2, 2]);
  });
});

describe("objcSetSource()", () => {
  const objectOf = (declaredType: string, set: SetValue, encodedType = "id") =>
    new ObjC.Object((objcSetSource(encodedType, declaredType, set)() as { bits: NativePointer }).bits);

  it("rejects a value that would be an object of another class", () => {
    expect(() => objectOf("NSString *", 5)).toThrow("the value would be an NSNumber, not an object of NSString");
    expect(() => objectOf("NSNumber *", "5")).toThrow("the value would be an NSString, not an object of NSNumber");
    expect(() => objectOf("NSURL *", "https://example.org")).toThrow("not an object of NSURL");
    expect(() => objectOf("NSMutableString *", { hex: "00" })).toThrow("not an object of NSMutableString");
    expect(() => objectOf("NSMutableData *", "x")).toThrow("not an object of NSMutableData");
    expect(() => objectOf("NSMutableSet *", 5)).toThrow("not an object of NSMutableSet");
    expect(() => objectOf("FrookyUnknownClass *", "x")).toThrow("not an object of FrookyUnknownClass");
    expect(() => objectOf("id", "x", "NSNumber *")).toThrow("not an object of NSNumber");
    expect(() => objectOf("Class", "NSString", "Class")).toThrow("frooky can only set it to '~'");
  });

  it("takes a value that fits the declared class", () => {
    expect(objectOf("NSString *", "x").toString()).toBe("x");
    expect(objectOf("NSNotificationName", "x").toString()).toBe("x");
    expect(Number(objectOf("NSArray<NSString *> *", ["x"]).count())).toBe(1);
    expect(Number(objectOf("NSMutableArray *", ["x"]).count())).toBe(1);
    expect(Number(objectOf("NSDictionary *", { a: "x" }).count())).toBe(1);
    expect(Number(objectOf("NSNumber *", 5).intValue())).toBe(5);
  });

  it("gives every call a mutable string or data of its own", () => {
    const text = objcSetSource("id", "NSMutableString *", "a");
    const data = objcSetSource("id", "NSMutableData *", { hex: "0001" });
    const next = (source: ObjcSetSource) => new ObjC.Object((source() as { bits: NativePointer }).bits);
    const changedText = next(text);
    changedText.appendString_(nsString("b"));
    expect(changedText.toString()).toBe("ab");
    expect(next(text).toString()).toBe("a");
    const changedData = next(data);
    changedData.setLength_(5);
    expect(Number(changedData.length())).toBe(5);
    expect(Number(next(data).length())).toBe(2);
  });

  it("rejects nil in a list and in a map", () => {
    expect(() => objectOf("NSArray *", ["a", null])).toThrow("a list or map can't contain nil");
    expect(() => objectOf("NSDictionary *", { a: null })).toThrow("a list or map can't contain nil");
  });

  it("sets large integers exactly", () => {
    const max = { $integer: "18446744073709551615" };
    expect(objcSetSource("unsigned long long", "NSUInteger", max)()).toEqual({ bits: ptr("0xffffffffffffffff") });
    expect(objectOf("NSNumber *", max).stringValue().toString()).toBe("18446744073709551615");
    expect(objectOf("NSNumber *", { $integer: "-9007199254740993" }).stringValue().toString()).toBe("-9007199254740993");
    expect(() => objcSetSource("long long", "NSInteger", max)).toThrow("is out of the range");
  });

  it("sets a block to nil", () => {
    expect(objcSetSource("block", "id", null)()).toEqual({ bits: NULL });
  });
});
