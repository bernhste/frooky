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
    expect(overriding).toEqual(methods.map((method) => subclassesOverriding(base, [method])[0]));
  });
});
