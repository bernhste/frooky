import ObjC from "frida-objc-bridge";
import type { AgentContext } from "../../../shared/hook/agentContext";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../../../shared/defaultValues";
import type { ObjcHookDeclaration } from "../../../shared/hook/hookDeclaration";
import type { Resolution } from "../../../shared/hook/hookManager";
import { isWaiting } from "../../../shared/hook/hookManager";
import { logger } from "../../../shared/logger";
import type { PlatformStackTrace } from "../../../shared/platformStackTrace";
import { untilHooked } from "../../../shared/testSupport";
import type { ObjcHook } from "./objcHook";
import type { ObjcHookEvent } from "./objcHookEvent";
import type { ObjcHookOptions } from "./objcHookManager";
import { ObjcHookManager } from "./objcHookManager";

export const CLASS_NAME = "FrookyObjcHookManagerTest";
// swizzles every method that can be, also where the Interceptor works, e.g. in the iOS Simulator
export const SWIZZLE: ObjcHookOptions = { mechanism: "swizzle" };
export const stackTrace: PlatformStackTrace = { build: () => ({ javaStackTrace: [], nativeStackTrace: [] }) };

export const nsString = (text: string): ObjC.Object => ObjC.classes.NSString.stringWithUTF8String_(Memory.allocUtf8String(text));

// A class of this test only, registered once per process: its methods run nowhere else, so every event is the test's
export const TestClass: ObjC.Object =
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
export const OVERRIDING_NAME = `${CLASS_NAME}Overriding`;
const INHERITING_NAME = `${CLASS_NAME}Inheriting`;
export const OverridingClass: ObjC.Object =
  ObjC.classes[OVERRIDING_NAME] ??
  ObjC.registerClass({
    name: OVERRIDING_NAME,
    super: TestClass,
    methods: { "- add:to:": { retType: "int", argTypes: ["int", "int"], implementation: (a: number, b: number) => a + b + 100 } },
  });
export const InheritingClass: ObjC.Object = ObjC.classes[INHERITING_NAME] ?? ObjC.registerClass({ name: INHERITING_NAME, super: TestClass });

// a class whose -first:, -second: and +third: share one implementation, as a release build folds methods of the same
// machine code into one; -other: has its own
export const FOLDED_NAME = `${CLASS_NAME}Folded`;
export const FoldedClass: ObjC.Object = ObjC.classes[FOLDED_NAME] ?? registerFoldedClass();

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
export function doubleBitsAsInt(value: number): number {
  const bits = Memory.alloc(8);
  bits.writeDouble(value);
  return bits.readS32();
}

// the warnings resolveHooks() logs while it resolves `declarations`, and its hooks
export async function resolveWithWarnings(manager: ObjcHookManager, declarations: ObjcHookDeclaration[]): Promise<[ObjcHook[], string[]]> {
  const warnSpy = spyOn(logger, "warn");
  try {
    const [hooks] = await resultsOf(await manager.resolveHooks(declarations));
    return [hooks!, warnSpy.mock.calls.map(([message]) => message as string)];
  } finally {
    warnSpy.mockRestore();
  }
}

export function objcHook(method: string, overrides: Partial<ObjcHookDeclaration> = {}): ObjcHookDeclaration {
  return { objcClass: CLASS_NAME, method, hookSettings: DEFAULT_HOOK_SETTINGS, decoderSettings: DEFAULT_BASE_DECODER_SETTINGS, ...overrides };
}

export async function resultsOf<T>(resolutions: Resolution<T>[]): Promise<T[]> {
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
export async function eventsOf(declarations: ObjcHookDeclaration | ObjcHookDeclaration[], call: () => void): Promise<ObjcHookEvent[]> {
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

export let instance: ObjC.Object;

// Call it in the describe() of a test file that uses `instance`.
export function useTestInstance(): void {
  beforeAll(() => {
    instance = TestClass.alloc().init();
  });

  afterAll(() => {
    instance.release();
  });
}
