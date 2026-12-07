import { locateSwiftReturnValue, planSwiftArgs, readSwiftValue, SwiftArgsPlan, SwiftRegister, SwiftValueLocation } from "./swiftArgLocator";
import { SwiftMethodSignature } from "./swiftMethodDeclaration";
import { layoutOfTypeName, SwiftLayout, tupleLayout } from "./swiftTypeLayout";

// Types of an app, as the Swift runtime would give their layouts
const APP_TYPES: Record<string, () => SwiftLayout> = {
  "MyApp.Session": () => ({ ...layoutOf("Swift.AnyObject")!, typeName: "MyApp.Session" }),
  "__C.NSData": () => ({ ...layoutOf("@convention(block) () -> ()")!, typeName: "__C.NSData" }),
  "MyApp.Mixed": () => tupleLayout([layoutOf("Swift.Double")!, layoutOf("Swift.Int")!]),
  "MyApp.Five": () => tupleLayout(Array(5).fill(layoutOf("Swift.Int"))),
  "Foundation.URL": () => ({ typeName: "Foundation.URL", size: 16, alignment: 8, extraInhabitants: 1, shape: { kind: "opaque" } }),
};

const layoutOf = (typeName: string): SwiftLayout | undefined => layoutOfTypeName(typeName, (name) => APP_TYPES[name]?.());

function plan(...argTypeNames: string[]): SwiftArgsPlan {
  const signature: SwiftMethodSignature = { methodName: "f", argLabels: argTypeNames.map(() => ""), argTypeNames, retTypeName: "()" };
  return planSwiftArgs(signature, layoutOf);
}

// A value of `size` bytes in these registers, a word each from offset 0
function inRegisters(size: number, ...registers: SwiftRegister[]): SwiftValueLocation {
  return { kind: "registers", size, parts: registers.map((register, i) => ({ register, offset: i * 8, byteLength: 8 })) };
}
const x = (n: number): SwiftRegister => ({ x: n });
const d = (n: number): SwiftRegister => ({ fp: n, byteLength: 8 });
const s = (n: number): SwiftValueLocation => ({
  kind: "registers",
  size: 4,
  parts: [{ register: { fp: n, byteLength: 4 }, offset: 0, byteLength: 4 }],
});
const int = (size: number, n: number): SwiftValueLocation => ({ kind: "registers", size, parts: [{ register: x(n), offset: 0, byteLength: size }] });
const address = (n: number): SwiftValueLocation => ({ kind: "address", register: n });

// A CPU context with these registers, as Frida gives it on arm64: x registers as pointers, d and s ones as numbers
function contextOf(registers: Record<string, NativePointer | number>): CpuContext {
  return registers as unknown as CpuContext;
}

describe("swiftArgLocator", () => {
  describe("planSwiftArgs()", () => {
    it("puts integers, Bool and pointers in the next x register each", () => {
      expect(plan("Swift.Int", "Swift.UInt8", "Swift.Bool", "Swift.UnsafeRawPointer", "Swift.UnsafePointer<Swift.UInt8>")).toEqual({
        args: [int(8, 0), int(1, 1), int(1, 2), int(8, 3), int(8, 4)],
      });
    });

    it("counts Float and Double in the floating-point registers, apart from the x registers", () => {
      expect(plan("Swift.Int", "Swift.Double", "Swift.Int", "Swift.Float", "CoreGraphics.CGFloat")).toEqual({
        args: [int(8, 0), inRegisters(8, d(0)), int(8, 1), s(1), inRegisters(8, d(2))],
      });
    });

    it("puts a String and a Character in two x registers", () => {
      expect(plan("Swift.Bool", "Swift.String", "Swift.Character")).toEqual({
        args: [int(1, 0), inRegisters(16, x(1), x(2)), inRegisters(16, x(3), x(4))],
      });
    });

    it("passes a class instance and an Optional of one as a reference, also of an Objective-C class", () => {
      expect(plan("MyApp.Session", "Swift.Optional<MyApp.Session>", "__C.NSData", "Swift.Optional<Swift.UnsafeRawPointer>")).toEqual({
        args: [int(8, 0), int(8, 1), int(8, 2), int(8, 3)],
      });
    });

    it("places SDK C enums, option sets and typed constants in x or floating-point registers by their C type", () => {
      expect(
        plan("__C.NSURLRequestCachePolicy", "__C.UILayoutPriority", "__C.CLAuthorizationStatus", "__C.UIFontWeight", "__C.NSURLResourceKey"),
      ).toEqual({
        args: [int(8, 0), s(0), int(4, 1), inRegisters(8, d(1)), int(8, 2)],
      });
    });

    it("splits a small struct into its fields, an Optional of a number into the value and its tag", () => {
      expect(plan("Swift.Int", "MyApp.Mixed", "Swift.Optional<Swift.Double>")).toEqual({
        args: [
          int(8, 0),
          {
            kind: "registers",
            size: 16,
            parts: [
              { register: d(0), offset: 0, byteLength: 8 },
              { register: x(1), offset: 8, byteLength: 8 },
            ],
          },
          {
            kind: "registers",
            size: 9,
            parts: [
              { register: x(2), offset: 0, byteLength: 8 },
              { register: x(3), offset: 8, byteLength: 1 },
            ],
          },
        ],
      });
    });

    it("passes a value of more than 4 parts, a library's struct that isn't @frozen and an inout argument by address", () => {
      expect(plan("MyApp.Five", "Foundation.URL", "inout Swift.Int", "Swift.Int")).toEqual({ args: [address(0), address(1), address(2), int(8, 3)] });
    });

    it("skips a method with an argument of a type it doesn't know the layout of, which would move the ones after it", () => {
      for (const type of ["MyApp.Point", "A", "Swift.Optional<A>", "MyApp.Box<Swift.Int>"]) {
        expect(plan("Swift.Int", type)).toEqual({ skipReason: `frooky doesn't know where a '${type}' argument is passed yet` });
      }
    });

    it("skips a method with more arguments than argument registers of a kind", () => {
      expect(plan(...Array(8).fill("Swift.Int"))).toHaveProperty("args");
      expect(plan(...Array(9).fill("Swift.Int"))).toEqual({ skipReason: "it passes arguments on the stack, which frooky doesn't read yet" });
      expect(plan(...Array(7).fill("Swift.Int"), "Swift.String")).toHaveProperty("skipReason");
      expect(plan(...Array(9).fill("Swift.Double"))).toHaveProperty("skipReason");
    });

    it("skips an async method", () => {
      const signature: SwiftMethodSignature = { methodName: "f", argLabels: [], argTypeNames: [], retTypeName: "Swift.Int", isAsync: true };
      expect(planSwiftArgs(signature, layoutOf)).toEqual({ skipReason: "frooky doesn't know the calling convention of an async method yet" });
    });
  });

  describe("locateSwiftReturnValue()", () => {
    it("returns a value in the registers of a first argument: x0, d0 or s0, x0 and x1", () => {
      expect(
        ["Swift.Int", "Swift.Double", "Swift.Float", "Swift.String", "MyApp.Session"].map((type) => locateSwiftReturnValue(type, layoutOf)),
      ).toEqual([int(8, 0), inRegisters(8, d(0)), s(0), inRegisters(16, x(0), x(1)), int(8, 0)]);
    });

    it("returns a value passed by address at the address the caller put in x8", () => {
      expect(["MyApp.Five", "Swift.Optional<Foundation.URL>"].map((type) => locateSwiftReturnValue(type, layoutOf))).toEqual([
        { kind: "returnBuffer" },
        { kind: "returnBuffer" },
      ]);
    });

    it("doesn't locate a return value of a type it doesn't know the layout of", () => {
      expect(locateSwiftReturnValue("MyApp.Point", layoutOf)).toBeUndefined();
    });
  });

  describe("readSwiftValue()", () => {
    it("copies the registers' bytes to their parts' offsets, a floating-point register's 4 or 8 low bytes", () => {
      const context = contextOf({ x0: ptr("0x796b6f6f7266"), x1: ptr("0xe600000000000000"), x2: ptr("0x1ff"), d0: 1.5, s1: 2.5 });

      const text = readSwiftValue(context, inRegisters(16, x(0), x(1)));
      const double = readSwiftValue(context, inRegisters(8, d(0)));
      const float = readSwiftValue(context, s(1));
      const mixed = readSwiftValue(context, {
        kind: "registers",
        size: 9,
        parts: [
          { register: d(0), offset: 0, byteLength: 8 },
          { register: x(2), offset: 8, byteLength: 1 },
        ],
      });

      expect([text.handle.readU64().toString(16), text.handle.add(8).readU64().toString(16)]).toEqual(["796b6f6f7266", "e600000000000000"]);
      expect([double.handle.readDouble(), float.handle.readFloat()]).toEqual([1.5, 2.5]);
      expect([mixed.handle.readDouble(), mixed.handle.add(8).readU8()]).toEqual([1.5, 0xff]);
    });

    it("takes a value by address from its register, and one returned by address from the address x8 held", () => {
      expect(readSwiftValue(contextOf({ x2: ptr("0x1234") }), address(2)).handle).toEqual(ptr("0x1234"));
      expect(readSwiftValue(contextOf({}), { kind: "returnBuffer" }, ptr("0x5678")).handle).toEqual(ptr("0x5678"));
    });
  });
});
