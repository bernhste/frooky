import ObjC from "frida-objc-bridge";
import { canCompileCModule, itWithCModule } from "../../shared/testSupport";
import type { ObjcMethodRef, SubclassIndex } from "./objcSubclasses";
import { buildSubclassIndex, subclassesOverriding } from "./objcSubclasses";

function classCount(): number {
  return ObjC.api.objc_getClassList(NULL, 0);
}

function sortedAddresses(classes: NativePointer[]): string[] {
  return classes.map((objcClass) => objcClass.toString()).sort();
}

describe("buildSubclassIndex()", () => {
  for (const inJs of [false, true]) {
    (inJs || canCompileCModule ? it : it.skip)(`lists each subclass once and after its superclass ${inJs ? "in JS" : "in native code"}`, () => {
      const base: NativePointer = ObjC.classes.UIResponder.handle;

      const subclasses = buildSubclassIndex(classCount(), inJs)(base);

      expect(subclasses.length).toBeGreaterThan(100);
      const seen = new Set([base.toString()]);
      const misplaced: string[] = [];
      for (const subclass of subclasses) {
        const superclass: NativePointer = ObjC.api.class_getSuperclass(subclass);
        if (seen.has(subclass.toString()) || !seen.has(superclass.toString())) misplaced.push(ObjC.api.class_getName(subclass).readUtf8String());
        seen.add(subclass.toString());
      }
      expect(misplaced).toEqual([]);
      expect(seen.has(ObjC.classes.UIButton.handle.toString())).toBe(true);
    });
  }

  itWithCModule("finds the same subclasses in native code as in JS", () => {
    const count = classCount();
    const inNativeCode: SubclassIndex = buildSubclassIndex(count);
    const inJs: SubclassIndex = buildSubclassIndex(count, true);

    const subclassCounts: Record<string, number> = {};
    for (const name of ["NSObject", "UIResponder", "NSData", "NSString", "NSMutableString", "NSProxy"]) {
      const base: NativePointer = ObjC.classes[name].handle;
      const subclasses = sortedAddresses(inNativeCode(base));
      subclassCounts[name] = subclasses.length;
      expect(sortedAddresses(inJs(base))).toEqual(subclasses);
    }
    // A class with most of the others below it, one with a deep tree and one with a handful.
    expect(subclassCounts.NSObject).toBeGreaterThan(count / 2);
    expect(subclassCounts.UIResponder).toBeGreaterThan(100);
    expect(subclassCounts.NSMutableString).toBeGreaterThan(0);
  });
});

describe("subclassesOverriding()", () => {
  it("finds the same subclasses for many methods at once as for each one", () => {
    const base = ObjC.classes.NSData;
    const methods = base.$ownMethods.map((name: string): ObjcMethodRef => {
      return { kind: name[0] as "-" | "+", selector: name.slice(2), implementation: base[name].implementation };
    });

    const overriding = subclassesOverriding(base, methods);

    expect(methods.length).toBeGreaterThan(10);
    expect(overriding.some((names) => names.length > 1)).toBe(true);
    // A lookup scans every class, so only some methods are looked up alone: those with the most subclasses and some with none.
    const bySubclasses = [...methods.keys()].sort((a, b) => overriding[b].length - overriding[a].length);
    const sample = [...bySubclasses.slice(0, 8), ...bySubclasses.slice(-4)];
    expect(sample.map((index) => overriding[index])).toEqual(sample.map((index) => subclassesOverriding(base, [methods[index]])[0]));
  });
});
