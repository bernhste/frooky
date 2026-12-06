import { locateSwiftReturnValue, planSwiftArgs, readSwiftValue, SwiftArgsPlan, SwiftValueLocation } from "./swiftArgLocator";
import { SwiftMethodSignature } from "./swiftMethodDeclaration";

const CLASSES = new Set(["MyApp.Session", "__C.NSData"]);
const isClass = (type: string) => CLASSES.has(type);

function plan(...argTypeNames: string[]): SwiftArgsPlan {
  const signature: SwiftMethodSignature = { methodName: "f", argLabels: argTypeNames.map(() => ""), argTypeNames, retTypeName: "()" };
  return planSwiftArgs(signature, isClass);
}

const x = (...numbers: number[]): SwiftValueLocation => ({ kind: "registers", registers: numbers.map((n) => ({ x: n })) });
const d = (n: number): SwiftValueLocation => ({ kind: "registers", registers: [{ fp: n, byteLength: 8 }] });
const s = (n: number): SwiftValueLocation => ({ kind: "registers", registers: [{ fp: n, byteLength: 4 }] });
const reference = (n: number): SwiftValueLocation => ({ kind: "reference", register: n });

// A CPU context with these registers, as Frida gives it on arm64: x registers as pointers, d and s ones as numbers
function contextOf(registers: Record<string, NativePointer | number>): CpuContext {
  return registers as unknown as CpuContext;
}

describe("swiftArgLocator", () => {
  describe("planSwiftArgs()", () => {
    it("puts integers, Bool and pointers in the next x register each", () => {
      expect(plan("Swift.Int", "Swift.UInt8", "Swift.Bool", "Swift.UnsafeRawPointer", "Swift.UnsafePointer<Swift.UInt8>")).toEqual({
        args: [x(0), x(1), x(2), x(3), x(4)],
      });
    });

    it("counts Float and Double in the floating-point registers, apart from the x registers", () => {
      expect(plan("Swift.Int", "Swift.Double", "Swift.Int", "Swift.Float", "CoreGraphics.CGFloat")).toEqual({
        args: [x(0), d(0), x(1), s(1), d(2)],
      });
    });

    it("puts a String and a Character in two x registers", () => {
      expect(plan("Swift.Bool", "Swift.String", "Swift.Character")).toEqual({ args: [x(0), x(1, 2), x(3, 4)] });
    });

    it("passes a class instance and an Optional of one as a reference, also of an Objective-C class", () => {
      expect(plan("MyApp.Session", "Swift.Optional<MyApp.Session>", "__C.NSData", "Swift.Optional<Swift.UnsafeRawPointer>")).toEqual({
        args: [reference(0), reference(1), reference(2), x(3)],
      });
    });

    it("skips a method with an argument of another type, which would move the ones after it", () => {
      for (const type of [
        "MyApp.Point",
        "Swift.Optional<Swift.Int>",
        "[Swift.String]",
        "inout Swift.Int",
        "A",
        "Swift.Optional<Swift.Optional<MyApp.Session>>",
      ]) {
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
      expect(planSwiftArgs(signature, isClass)).toEqual({ skipReason: "frooky doesn't know the calling convention of an async method yet" });
    });
  });

  describe("locateSwiftReturnValue()", () => {
    it("returns a value in the registers of a first argument: x0, d0 or s0, x0 and x1", () => {
      expect(
        ["Swift.Int", "Swift.Double", "Swift.Float", "Swift.String", "MyApp.Session"].map((type) => locateSwiftReturnValue(type, isClass)),
      ).toEqual([x(0), d(0), s(0), x(0, 1), reference(0)]);
    });

    it("doesn't locate a return value of another type", () => {
      expect(locateSwiftReturnValue("Foundation.Date", isClass)).toBeUndefined();
    });
  });

  describe("readSwiftValue()", () => {
    it("copies the registers' bytes, a floating-point register's 4 or 8 low bytes", () => {
      const context = contextOf({ x0: ptr("0x796b6f6f7266"), x1: ptr("0xe600000000000000"), d0: 1.5, s1: 2.5 });

      const text = readSwiftValue(context, { kind: "registers", registers: [{ x: 0 }, { x: 1 }] });
      const double = readSwiftValue(context, { kind: "registers", registers: [{ fp: 0, byteLength: 8 }] });
      const float = readSwiftValue(context, { kind: "registers", registers: [{ fp: 1, byteLength: 4 }] });

      expect([text.handle.readU64().toString(16), text.handle.add(8).readU64().toString(16)]).toEqual(["796b6f6f7266", "e600000000000000"]);
      expect([double.handle.readDouble(), float.handle.readFloat()]).toEqual([1.5, 2.5]);
    });

    it("takes a reference as it is", () => {
      expect(readSwiftValue(contextOf({ x2: ptr("0x1234") }), { kind: "reference", register: 2 }).handle).toEqual(ptr("0x1234"));
    });
  });
});
