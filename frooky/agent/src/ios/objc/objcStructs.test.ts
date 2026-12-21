import ObjC from "frida-objc-bridge";
import { AgentContext } from "../../shared/hook/agentContext";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../../shared/defaultValues";
import { isWaiting } from "../../shared/hook/hookManager";
import { PlatformStackTrace } from "../../shared/platformStackTrace";
import { untilHooked } from "../../shared/testSupport";
import { ObjcHook } from "./hook/objcHook";
import { ObjcHookEvent } from "./hook/objcHookEvent";
import { ObjcHookManager, ObjcHookMechanism } from "./hook/objcHookManager";
import { swizzleCallTypes } from "./hook/objcSwizzle";
import { parseObjcMethodEncoding } from "./objcTypeEncoding";

type Types = NativeFunctionArgumentType[];
type Case = {
  name: string;
  encoding: string;
  returns: string | Types;
  args: Types;
  values: unknown[];
  decoded: unknown[];
  returned?: unknown;
  decodedReturn?: unknown;
};

const D = "double";
const P = "pointer";
const RANGE = [P, P] as unknown as NativeFunctionArgumentType;
const RECT = [
  [D, D],
  [D, D],
] as unknown as NativeFunctionArgumentType;
const struct = (...types: string[]) => types as unknown as NativeFunctionArgumentType;
const RECT_VALUE = [
  [1.5, 2.5],
  [3.5, 4.5],
];
const RECT_DECODED = { origin: { x: 1.5, y: 2.5 }, size: { width: 3.5, height: 4.5 } };

// libffi, which calls the methods, places the arguments on its own.
const CASES: Case[] = [
  {
    name: "a struct that doesn't fit into the last integer register, and the integers after it, on the stack",
    encoding: "v@:qqqqq{_NSRange=QQ}qd",
    returns: "void",
    args: [P, P, P, P, P, RANGE, P, D],
    values: [ptr(1), ptr(2), ptr(3), ptr(4), ptr(5), [ptr(6), ptr(7)], ptr(8), 9.5],
    decoded: ["1", "2", "3", "4", "5", { location: "6", length: "7" }, "8", 9.5],
  },
  {
    name: "doubles in registers, and on the stack once four don't fit",
    encoding: "v@:{CGRect={CGPoint=dd}{CGSize=dd}}d{CGRect={CGPoint=dd}{CGSize=dd}}dq",
    returns: "void",
    args: [RECT, D, RECT, D, P],
    values: [RECT_VALUE, 5.5, RECT_VALUE, 6.5, ptr(7)],
    decoded: [RECT_DECODED, 5.5, RECT_DECODED, 6.5, "7"],
  },
  {
    name: "floats, one per register",
    encoding: "v@:{?=ff}{?=[3f]}fi",
    returns: "void",
    args: [struct("float", "float"), [["float", "float", "float"]] as unknown as NativeFunctionArgumentType, "float", "int32"],
    values: [[1.5, 2.5], [[3.5, 4.5, 5.5]], 6.5, -7],
    decoded: [[1.5, 2.5], [[3.5, 4.5, 5.5]], 6.5, -7],
  },
  {
    name: "small fields with their signs in shared registers",
    encoding: "v@:{?=csSi}{?=qB}{?=dq}q",
    returns: "void",
    args: [struct("int8", "int16", "uint16", "int32"), struct(P, "uint8"), struct(D, P), P],
    values: [[-1, -2, 65535, -3], [ptr(4), 1], [5.5, ptr(6)], ptr(7)],
    decoded: [[-1, -2, 65535, -3], ["4", true], [5.5, "6"], "7"],
  },
  {
    name: "a large struct by its address",
    encoding: "v@:{Big=qqi}q",
    returns: "void",
    args: [struct(P, P, "int32"), P],
    values: [[ptr(1), ptr(2), -3], ptr(4)],
    decoded: [["1", "2", -3], "4"],
  },
  {
    name: "returned integers",
    encoding: "{_NSRange=QQ}@:",
    returns: RANGE as Types,
    args: [],
    values: [],
    decoded: [],
    returned: [ptr(1), ptr(2)],
    decodedReturn: { location: "1", length: "2" },
  },
  {
    name: "returned doubles",
    encoding: "{CGRect={CGPoint=dd}{CGSize=dd}}@:q",
    returns: RECT as Types,
    args: [P],
    values: [ptr(1)],
    decoded: ["1"],
    returned: RECT_VALUE,
    decodedReturn: RECT_DECODED,
  },
  {
    name: "returned floats",
    encoding: "{?=ff}@:",
    returns: struct("float", "float") as Types,
    args: [],
    values: [],
    decoded: [],
    returned: [1.5, 2.5],
    decodedReturn: [1.5, 2.5],
  },
  {
    name: "a large struct returned in memory",
    encoding: "{Big=qqi}@:",
    returns: struct(P, P, "int32") as Types,
    args: [],
    values: [],
    decoded: [],
    returned: [ptr(1), ptr(2), -3],
    decodedReturn: ["1", "2", -3],
  },
];

const CLASS_NAME = "FrookyStructTest";
const TestClass: ObjC.Object = ObjC.classes[CLASS_NAME] ?? ObjC.registerClass({ name: CLASS_NAME });
const stackTrace: PlatformStackTrace = { build: () => ({ javaStackTrace: [], nativeStackTrace: [] }) };
const implementations: NativeCallback<any, any>[] = [];

async function call(test: Case, index: number, mechanism: ObjcHookMechanism): Promise<{ event: ObjcHookEvent; got: unknown[]; result: unknown }> {
  const selector = `${mechanism}${index}${":".repeat(test.args.length)}`;
  let got: unknown[] = [];
  const types = [P, P, ...test.args] as any;
  const implementation = new NativeCallback(
    (_self: unknown, _cmd: unknown, ...args: unknown[]) => {
      got = args;
      return test.returned as any;
    },
    test.returns as any,
    types,
  );
  implementations.push(implementation);
  ObjC.api.class_addMethod(TestClass.handle, ObjC.selector(selector), implementation, Memory.allocUtf8String(test.encoding));
  const events: ObjcHookEvent[] = [];
  const agent = { addEventToLog: (event: ObjcHookEvent) => events.push(event) } as unknown as AgentContext;
  const manager = new ObjcHookManager(stackTrace, agent, { mechanism });
  const declaration = {
    objcClass: CLASS_NAME,
    method: `-${selector}`,
    hookSettings: DEFAULT_HOOK_SETTINGS,
    decoderSettings: DEFAULT_BASE_DECODER_SETTINGS,
  };
  const [resolution] = await manager.resolveHooks([declaration]);
  const hooks = await resolution;
  if (!hooks || isWaiting(hooks)) throw new Error("no hook");
  expect(manager.registerHooks(hooks as ObjcHook[])).toBe(1);
  const instance = TestClass.alloc().init();
  let result: unknown;
  try {
    const send = new NativeFunction(ObjC.api.objc_msgSend, test.returns as any, types) as unknown as (...args: unknown[]) => unknown;
    await untilHooked(
      () => (result = send(instance.handle, ObjC.selector(selector), ...test.values)),
      () => events.length > 0,
    );
  } finally {
    manager.unregisterHooks(hooks as ObjcHook[]);
    instance.release();
  }
  return { event: events[0], got, result };
}

describe("structs by value in Objective-C methods", () => {
  for (const mechanism of ["auto", "swizzle"] as const) {
    for (const [index, test] of CASES.entries()) {
      it(`decodes ${test.name} (${mechanism})`, async () => {
        const { event, got, result } = await call(test, index, mechanism);

        expect((event.argsIn ?? []).map((arg) => arg.value)).toEqual(test.decoded);
        expect(event.returnValue?.value).toEqual(test.decodedReturn);
        // The method and its caller get what they would without the hook.
        expect(JSON.stringify(got)).toBe(JSON.stringify(test.values));
        expect(JSON.stringify(result)).toBe(JSON.stringify(test.returned));
      });
    }
  }

  it("doesn't swizzle a method with a small struct on the stack, which libffi passes on differently than Clang", () => {
    const typesOf = (encoding: string) => {
      const { argTypes, returnType, ...structs } = parseObjcMethodEncoding(encoding);
      return swizzleCallTypes({ encodedArgTypes: argTypes, encodedReturnType: returnType, ...structs });
    };

    expect(typesOf("v@:qqqqqq{?=cS}i")).toBeUndefined();
    expect(typesOf("v@:qqqqq{?=cS}i")?.argTypes).toHaveLength(7);
  });
});
