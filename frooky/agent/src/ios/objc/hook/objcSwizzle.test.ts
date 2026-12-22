import ObjC from "frida-objc-bridge";
import { NativeCallerFilter } from "../../../gum/nativeCallerFilter";
import { stackBounds } from "../../../gum/unsafeContext";
import type { CallerFilter } from "../../../shared/frookySettings";
import type { HookStackTrace, UnsafeContext } from "../../../shared/platformStackTrace";
import { LIBC } from "../../../shared/testSupport";
import type { ObjcHook } from "./objcHook";
import type { SwizzledObjcHook } from "./objcSwizzle";
import { callbackArgTypes, ObjcSwizzler, swizzleCallTypes } from "./objcSwizzle";

const CLASS_NAME = "FrookyObjcSwizzleTest";
const IDLE_MS = 50;

// A class of this test only, registered once per process, whose method the tests swizzle directly
const TestClass: ObjC.Object =
  ObjC.classes[CLASS_NAME] ??
  ObjC.registerClass({
    name: CLASS_NAME,
    methods: { "- add:to:": { retType: "int", argTypes: ["int", "int"], implementation: (a: number, b: number) => a + b } },
  });

const method = (): NativePointer => TestClass["- add:to:"].handle;
const implementation = (): NativePointer => ObjC.api.method_getImplementation(method());

// A hook that runs `onEnter` on every call of the swizzled method and records no event
function swizzledHook(onEnter: () => void): SwizzledObjcHook {
  return {
    hook: {} as ObjcHook,
    needsStackTrace: false,
    maxStackFrames: 0,
    enterSwizzled: () => {
      onEnter();
      return undefined;
    },
    leaveSwizzled: () => {},
  };
}

// A hook that records the stack trace of each call, with up to 8 native frames
function tracingHook(stackTraces: HookStackTrace[]): SwizzledObjcHook {
  return {
    hook: {} as ObjcHook,
    needsStackTrace: true,
    maxStackFrames: 8,
    enterSwizzled: (_self, _args, buildStackTrace) => {
      stackTraces.push(buildStackTrace());
      return undefined;
    },
    leaveSwizzled: () => {},
  };
}

const TWO_INTS = swizzleCallTypes({ encodedArgTypes: ["int", "int"], encodedReturnType: "int" })!;

describe("callbackArgTypes()", () => {
  it("keeps whole registers, and the size of the arguments on the stack, so the original method gets the same values", () => {
    const types = callbackArgTypes(["int", "BOOL", "id", "double", "int", "int", "int", "BOOL", "short", "int", "float", "NSInteger"]);
    expect(types.join()).toBe("pointer,pointer,pointer,double,pointer,pointer,pointer,uint8,uint16,uint32,float,pointer");
  });
});

describe("ObjcSwizzler", () => {
  let instance: ObjC.Object;
  let original: NativePointer;

  beforeAll(() => {
    instance = TestClass.alloc().init();
    original = implementation();
  });

  afterAll(() => {
    ObjC.api.method_setImplementation(method(), original);
    instance.release();
  });

  it("swizzles and restores a method of a known class also for a subclass that has called it", async () => {
    const swizzler = new ObjcSwizzler(IDLE_MS);
    const subclass = ObjC.classes[`${CLASS_NAME}Child`] ?? ObjC.registerClass({ name: `${CLASS_NAME}Child`, super: TestClass });
    const child = subclass.alloc().init();
    let calls = 0;
    expect(child.add_to_(2, 3)).toBe(5);

    const hook = swizzledHook(() => calls++);
    swizzler.add(method(), original, TWO_INTS, { ...hook, hook: { classHandle: TestClass.handle } as ObjcHook });
    expect(child.add_to_(2, 3)).toBe(5);
    expect(await swizzler.restoreAll(5000)).toBe(true);
    expect(child.add_to_(2, 3)).toBe(5);

    expect(implementation()).toEqual(original);
    expect(calls).toBe(1);
    child.release();
  });

  describe("restoreAll()", () => {
    it("points every swizzled method at its original implementation again", async () => {
      const swizzler = new ObjcSwizzler(IDLE_MS);
      let calls = 0;
      swizzler.add(
        method(),
        original,
        TWO_INTS,
        swizzledHook(() => calls++),
      );
      expect(implementation()).not.toEqual(original);
      expect(instance.add_to_(2, 3)).toBe(5);

      expect(await swizzler.restoreAll(5000)).toBe(true);

      expect(implementation()).toEqual(original);
      expect(swizzler.retiredCount).toBe(0);
      expect(instance.add_to_(2, 3)).toBe(5);
      expect(calls).toBe(1);
    });

    it("keeps the callback of a call that is inside it until the call has returned through it", async () => {
      const swizzler = new ObjcSwizzler(IDLE_MS);
      let restoring: Promise<boolean> | undefined;
      let retiredDuringCall = 0;
      swizzler.add(
        method(),
        original,
        TWO_INTS,
        swizzledHook(() => {
          restoring ??= swizzler.restoreAll(5000);
          retiredDuringCall = swizzler.retiredCount;
        }),
      );

      expect(instance.add_to_(2, 3)).toBe(5);

      expect(implementation()).toEqual(original);
      expect(retiredDuringCall).toBe(1);
      expect(await restoring).toBe(true);
      expect(swizzler.retiredCount).toBe(0);
    });

    it("swizzles no method afterwards", async () => {
      const swizzler = new ObjcSwizzler(IDLE_MS);
      await swizzler.restoreAll(5000);

      expect(() =>
        swizzler.add(
          method(),
          original,
          TWO_INTS,
          swizzledHook(() => {}),
        ),
      ).toThrow("frooky is detaching");
      expect(implementation()).toEqual(original);
    });
  });

  describe("remove()", () => {
    it("restores the original implementation once the last hook is removed", async () => {
      const swizzler = new ObjcSwizzler(IDLE_MS);
      const first = swizzledHook(() => {});
      const second = swizzledHook(() => {});
      swizzler.add(method(), original, TWO_INTS, first);
      swizzler.add(method(), original, TWO_INTS, second);

      swizzler.remove(method(), first);
      expect(implementation()).not.toEqual(original);
      swizzler.remove(method(), second);

      expect(implementation()).toEqual(original);
      expect(await swizzler.restoreAll(5000)).toBe(true);
    });
  });

  describe("callerFilter", () => {
    // NSInvocation sends the message from CoreFoundation, with arguments and return values of any type.
    const invoke = (target: ObjC.Object, selector: string, args: NativePointer[]) => {
      const sel = ObjC.selector(selector);
      const invocation = ObjC.classes.NSInvocation.invocationWithMethodSignature_(target.methodSignatureForSelector_(sel));
      invocation.setSelector_(sel);
      args.forEach((arg, i) => invocation.setArgument_atIndex_(arg, i + 2));
      invocation.invokeWithTarget_(target);
    };
    const callers: CallerFilter[] = [{ equals: "CoreFoundation" }, { equals: LIBC }, { not: { equals: "CoreFoundation" } }];
    const methods: [selector: string, args: string[], returns: string][] = [
      ["frookyInt:", ["int"], "int"],
      ["frookyDoubles::", ["double", "double"], "double"],
      ["frookyVoid", [], "void"],
      ["frookyMany:::::::::", Array(9).fill("int64"), "pointer"],
    ];

    for (const [selector, argTypes, returnType] of methods) {
      it(`matches the module that sent the message, for a method with ${argTypes.length} arguments that returns ${returnType}`, async () => {
        const cls =
          ObjC.classes[`FrookyCaller${argTypes.length}`] ??
          ObjC.registerClass({
            name: `FrookyCaller${argTypes.length}`,
            methods: { [`- ${selector}`]: { retType: returnType, argTypes, implementation: () => (returnType === "pointer" ? NULL : 0) } },
          });
        const target = cls.alloc().init();
        const handle = cls[`- ${selector}`].handle;
        const toObjcType = (type: string) => ({ int64: "NSInteger", pointer: "id" })[type] ?? type;
        const callTypes = swizzleCallTypes({ encodedArgTypes: argTypes.map(toObjcType), encodedReturnType: toObjcType(returnType) })!;
        const filters = callers.map((caller) => new NativeCallerFilter(caller, selector));
        const entered = callers.map(() => 0);
        const swizzler = new ObjcSwizzler(IDLE_MS);
        const value = Memory.alloc(8);
        try {
          filters.forEach((callerFilter, i) =>
            swizzler.add(handle, ObjC.api.method_getImplementation(handle), callTypes, { ...swizzledHook(() => entered[i]++), callerFilter }),
          );
          invoke(
            target,
            selector,
            argTypes.map(() => value),
          );
        } finally {
          expect(await swizzler.restoreAll(5000)).toBe(true);
          filters.forEach((filter) => filter.dispose());
          target.release();
        }
        expect(entered).toEqual([1, 0, 0]);
      });
    }

    it("records a stack trace that starts with the code that sent the message", async () => {
      const swizzler = new ObjcSwizzler(IDLE_MS);
      const stackTraces: HookStackTrace[] = [];
      const [two, three] = [Memory.alloc(8).writeInt(2), Memory.alloc(8).writeInt(3)];
      swizzler.add(method(), original, TWO_INTS, tracingHook(stackTraces));
      try {
        invoke(instance, "add:to:", [two, three]);
      } finally {
        expect(await swizzler.restoreAll(5000)).toBe(true);
      }

      expect(stackTraces).toHaveLength(1);
      const modules = stackTraces[0].nativeStackTrace.map((frame) => /\(([^:]+):/.exec(frame)?.[1]);
      // -[NSInvocation invokeWithTarget:], -[NSInvocation invoke] and __invoking___
      expect(modules.slice(0, 3)).toEqual(Array(3).fill("CoreFoundation"));
      expect(modules.length).toBeGreaterThan(3);
    });

    it("is checked without a stack walk, so also on a signal stack", async () => {
      let checks = 0;
      const swizzler = new ObjcSwizzler(IDLE_MS, () => {
        checks++;
        return "signal-stack";
      });
      let entered = 0;
      const filtered = (matches: boolean): SwizzledObjcHook => ({
        ...swizzledHook(() => entered++),
        hook: {} as ObjcHook,
        callerFilter: { matches: () => matches } as unknown as NativeCallerFilter,
      });
      const [recorded, dropped] = [filtered(true), filtered(false)];
      swizzler.add(method(), original, TWO_INTS, recorded);
      swizzler.add(method(), original, TWO_INTS, dropped);

      expect(instance.add_to_(2, 3)).toBe(5);

      expect(await swizzler.restoreAll(5000)).toBe(true);
      expect(entered).toBe(1);
      expect(checks).toBe(0);
      expect([recorded, dropped].map(({ hook }) => hook.filteredCalls ?? 0)).toEqual([0, 1]);
    });
  });

  describe("on a signal stack or with little stack left", () => {
    for (const unsafeContext of ["signal-stack", "low-stack"] as const) {
      it(`skips the stack trace with ${unsafeContext}`, async () => {
        const swizzler = new ObjcSwizzler(IDLE_MS, () => unsafeContext);
        const stackTraces: HookStackTrace[] = [];
        swizzler.add(method(), original, TWO_INTS, tracingHook(stackTraces));

        expect(instance.add_to_(2, 3)).toBe(5);

        expect(await swizzler.restoreAll(5000)).toBe(true);
        expect(stackTraces).toEqual([{ javaStackTrace: [], nativeStackTrace: [], skipped: unsafeContext }]);
      });
    }

    it("checks once per call, with an address on the calling thread's stack", async () => {
      const contexts: (CpuContext | undefined)[] = [];
      const swizzler = new ObjcSwizzler(IDLE_MS, (ctx?: CpuContext): UnsafeContext | undefined => {
        contexts.push(ctx);
        return "low-stack";
      });
      const stackTraces: HookStackTrace[] = [];
      swizzler.add(method(), original, TWO_INTS, tracingHook(stackTraces));
      swizzler.add(method(), original, TWO_INTS, tracingHook(stackTraces));

      expect(instance.add_to_(2, 3)).toBe(5);

      expect(await swizzler.restoreAll(5000)).toBe(true);
      expect(stackTraces.map((stackTrace) => stackTrace.skipped)).toEqual(["low-stack", "low-stack"]);
      expect(contexts.length).toBe(1);
      const bounds = stackBounds()!;
      const sp = contexts[0]!.sp;
      expect(sp.compare(bounds.low) >= 0 && sp.compare(bounds.high) < 0).toBe(true);
    });

    it("doesn't walk the stack for a hook that drops the call by its arguments", async () => {
      let checks = 0;
      const swizzler = new ObjcSwizzler(IDLE_MS, () => {
        checks++;
        return undefined;
      });
      let entered = 0;
      swizzler.add(method(), original, TWO_INTS, { ...swizzledHook(() => entered++), needsStackTrace: true, maxStackFrames: 8 });

      expect(instance.add_to_(2, 3)).toBe(5);

      expect(await swizzler.restoreAll(5000)).toBe(true);
      expect(entered).toBe(1);
      expect(checks).toBe(0);
    });

    it("doesn't check calls when no hook walks the stack", async () => {
      let checks = 0;
      const swizzler = new ObjcSwizzler(IDLE_MS, () => {
        checks++;
        return "signal-stack";
      });
      let entered = 0;
      swizzler.add(
        method(),
        original,
        TWO_INTS,
        swizzledHook(() => entered++),
      );

      expect(instance.add_to_(2, 3)).toBe(5);

      expect(await swizzler.restoreAll(5000)).toBe(true);
      expect(entered).toBe(1);
      expect(checks).toBe(0);
    });
  });
});
