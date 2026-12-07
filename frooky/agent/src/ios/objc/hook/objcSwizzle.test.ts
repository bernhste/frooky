import ObjC from "frida-objc-bridge";
import { ObjcHook } from "./objcHook";
import { ObjcSwizzler, SwizzledObjcHook } from "./objcSwizzle";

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
});

export {};
