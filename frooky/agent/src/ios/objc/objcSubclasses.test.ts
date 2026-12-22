import ObjC from "frida-objc-bridge";
import type { ObjcMethodRef } from "./objcSubclasses";
import { subclassesOverriding } from "./objcSubclasses";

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
