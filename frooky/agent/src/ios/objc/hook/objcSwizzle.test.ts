import ObjC from "frida-objc-bridge";
import { NativeCallerFilter } from "../../../gum/nativeCallerFilter";
import { stackBounds } from "../../../gum/unsafeContext";
import { HookStackTrace, UnsafeContext } from "../../../shared/platformStackTrace";
import { ObjcHook } from "./objcHook";
import { callbackArgTypes, ObjcSwizzler, SwizzledObjcHook } from "./objcSwizzle";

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
    enterSwizzled: (_self, _args, stackTrace) => {
      stackTraces.push(stackTrace);
      return undefined;
    },
    leaveSwizzled: () => {},
  };
}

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

  describe("restoreAll()", () => {
    it("points every swizzled method at its original implementation again", async () => {
      const swizzler = new ObjcSwizzler(IDLE_MS);
      let calls = 0;
      swizzler.add(
        method(),
        original,
        ["int", "int"],
        "int",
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
        ["int", "int"],
        "int",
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
          ["int", "int"],
          "int",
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
      swizzler.add(method(), original, ["int", "int"], "int", first);
      swizzler.add(method(), original, ["int", "int"], "int", second);

      swizzler.remove(method(), first);
      expect(implementation()).not.toEqual(original);
      swizzler.remove(method(), second);

      expect(implementation()).toEqual(original);
      expect(await swizzler.restoreAll(5000)).toBe(true);
    });
  });

  describe("on a signal stack or with little stack left", () => {
    for (const unsafeContext of ["signal-stack", "low-stack"] as const) {
      it(`skips the stack trace with ${unsafeContext}`, async () => {
        const swizzler = new ObjcSwizzler(IDLE_MS, () => unsafeContext);
        const stackTraces: HookStackTrace[] = [];
        swizzler.add(method(), original, ["int", "int"], "int", tracingHook(stackTraces));

        expect(instance.add_to_(2, 3)).toBe(5);

        expect(await swizzler.restoreAll(5000)).toBe(true);
        expect(stackTraces).toEqual([{ javaStackTrace: [], nativeStackTrace: [], skipped: unsafeContext }]);
      });

      it(`drops the calls of a hook with a callerFilter with ${unsafeContext}, counted as filtered`, async () => {
        const swizzler = new ObjcSwizzler(IDLE_MS, () => unsafeContext);
        let entered = 0;
        const hook = swizzledHook(() => entered++);
        // matches every caller, so only the unsafe context can drop the call
        hook.callerFilter = { matches: () => true } as unknown as NativeCallerFilter;
        swizzler.add(method(), original, ["int", "int"], "int", hook);

        expect(instance.add_to_(2, 3)).toBe(5);

        expect(await swizzler.restoreAll(5000)).toBe(true);
        expect(entered).toBe(0);
        expect(hook.hook.filteredCalls).toBe(1);
      });
    }

    it("checks once per call, with an address on the calling thread's stack", async () => {
      const contexts: (CpuContext | undefined)[] = [];
      const swizzler = new ObjcSwizzler(IDLE_MS, (ctx?: CpuContext): UnsafeContext | undefined => {
        contexts.push(ctx);
        return "low-stack";
      });
      const stackTraces: HookStackTrace[] = [];
      swizzler.add(method(), original, ["int", "int"], "int", tracingHook(stackTraces));
      swizzler.add(method(), original, ["int", "int"], "int", tracingHook(stackTraces));

      expect(instance.add_to_(2, 3)).toBe(5);

      expect(await swizzler.restoreAll(5000)).toBe(true);
      expect(stackTraces.map((stackTrace) => stackTrace.skipped)).toEqual(["low-stack", "low-stack"]);
      expect(contexts.length).toBe(1);
      const bounds = stackBounds()!;
      const sp = contexts[0]!.sp;
      expect(sp.compare(bounds.low) >= 0 && sp.compare(bounds.high) < 0).toBe(true);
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
        ["int", "int"],
        "int",
        swizzledHook(() => entered++),
      );

      expect(instance.add_to_(2, 3)).toBe(5);

      expect(await swizzler.restoreAll(5000)).toBe(true);
      expect(entered).toBe(1);
      expect(checks).toBe(0);
    });
  });
});

export {};
