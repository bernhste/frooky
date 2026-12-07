import { enumLayout, layoutOfTypeName, lowerParts, optionalLayout, SwiftLayout, SwiftPart, tupleLayout } from "./swiftTypeLayout";

// Types of an app, as the Swift runtime would give their layouts
const APP_TYPES: Record<string, () => SwiftLayout> = {
  "MyApp.Session": () => ({ ...layout("Swift.AnyObject"), typeName: "MyApp.Session" }),
  "MyApp.Pair32": () => struct("MyApp.Pair32", "Swift.Int32", "Swift.Int32"),
  "MyApp.Mixed": () => struct("MyApp.Mixed", "Swift.Double", "Swift.Int"),
  "MyApp.Five": () => struct("MyApp.Five", ...Array(5).fill("Swift.Int")),
  "MyApp.Box<Swift.Int>": () => struct("MyApp.Box<Swift.Int>", "Swift.Int"),
  // a library's struct that isn't @frozen: its layout is private
  "Foundation.URL": () => ({ typeName: "Foundation.URL", size: 16, alignment: 8, extraInhabitants: 1, shape: { kind: "opaque" } }),
};

const nominal = (typeName: string) => APP_TYPES[typeName]?.();
const layout = (typeName: string) => layoutOfTypeName(typeName, nominal)!;

function struct(typeName: string, ...fieldTypes: string[]): SwiftLayout {
  const tuple = tupleLayout(fieldTypes.map(layout));
  return { ...tuple, typeName, shape: { kind: "struct", fields: tuple.shape.kind === "tuple" ? tuple.shape.elements : [] } };
}

const int = (offset: number, byteLength: number): SwiftPart => ({ offset, byteLength, float: false });
const float = (offset: number, byteLength: number): SwiftPart => ({ offset, byteLength, float: true });

const lowered = (typeName: string) => lowerParts(layout(typeName).parts!);

describe("swiftTypeLayout", () => {
  describe("layoutOfTypeName()", () => {
    it("knows the standard library's numbers, Bool, String and pointers, also without their module", () => {
      expect(
        ["Swift.Int", "Swift.Int8", "Bool", "Swift.Double", "Float", "Swift.String", "Swift.UnsafeRawPointer"].map((type) => layout(type).size),
      ).toEqual([8, 1, 1, 8, 4, 16, 8]);
      expect(layout("Swift.Double").parts).toEqual([float(0, 8)]);
      expect(layout("Swift.String").parts).toEqual([int(0, 8), int(8, 8)]);
    });

    it("writes an Optional with a tag byte after a value that uses all its bit patterns, without one otherwise", () => {
      expect([layout("Swift.Optional<Swift.Int>").size, layout("Swift.Optional<Swift.String>").size, layout("Swift.Bool?").size]).toEqual([9, 16, 1]);
      expect(layout("Swift.Optional<Swift.Int>").shape).toEqual({ kind: "optional", wrapped: layout("Swift.Int") });
    });

    it("lays out a tuple like a C struct, labeled or not", () => {
      const tuple = layout("(Swift.Int8, Swift.Double)");
      expect([tuple.typeName, tuple.size, tuple.alignment, tuple.parts]).toEqual(["(Swift.Int8, Swift.Double)", 16, 8, [int(0, 1), float(8, 8)]]);
      expect(layout("(code: Swift.Int, ok: Swift.Bool)").shape).toEqual({
        kind: "tuple",
        elements: [
          { name: "code", offset: 0, layout: layout("Swift.Int") },
          { name: "ok", offset: 8, layout: layout("Swift.Bool") },
        ],
      });
    });

    it("passes a closure as its function and context, a C function or block as one word", () => {
      expect(layout("(Swift.Int) -> Swift.Int").parts).toEqual([int(0, 8), int(8, 8)]);
      expect(layout("@escaping @Sendable (Swift.String) async throws -> ()").size).toBe(16);
      expect(layout("@convention(c) (Swift.Int32) -> Swift.Int32").parts).toEqual([int(0, 8)]);
      expect(layout("@convention(block) () -> ()").shape).toEqual({ kind: "reference", objc: true });
    });

    it("passes an Array, a Set and a Dictionary as a reference to their storage, also written with sugar", () => {
      expect(layout("Swift.Array<Swift.String>").shape).toEqual({ kind: "array", element: layout("Swift.String") });
      expect(layout("[Swift.Int]").shape).toEqual({ kind: "array", element: layout("Swift.Int") });
      expect(
        ["Swift.Set<Swift.Int>", "Swift.Dictionary<Swift.String, Swift.Int>", "[Swift.String : Swift.Int]"].map((type) => layout(type).parts),
      ).toEqual(Array(3).fill([int(0, 8)]));
    });

    it("lays out C structs, enums, option sets and typed constants of the iOS SDK without runtime metadata", () => {
      expect(layout("__C.CGPoint").parts).toEqual([float(0, 8), float(8, 8)]);
      expect([layout("__C.NSURLRequestCachePolicy").parts, layout("__C.NSURLRequestCachePolicy").shape]).toEqual([[int(0, 8)], { kind: "integer" }]);
      expect([layout("__C.CLAuthorizationStatus").parts, layout("__C.CLAuthorizationStatus").shape]).toEqual([
        [int(0, 4)],
        { kind: "integer", signed: true },
      ]);
      expect([layout("__C.UILayoutPriority").parts, layout("__C.UILayoutPriority").shape]).toEqual([[float(0, 4)], { kind: "float" }]);
      expect([layout("__C.UIFontWeight").parts, layout("__C.UIFontWeight").shape]).toEqual([[float(0, 8)], { kind: "float" }]);
      expect(layout("__C.NSURLResourceKey").shape).toEqual({ kind: "reference", objc: true, constant: true });
      // an object constant uses null for nil; an integer enum needs a tag byte
      expect([layout("Swift.Optional<__C.NSURLResourceKey>").size, layout("Swift.Optional<__C.NSURLRequestCachePolicy>").size]).toEqual([8, 9]);
    });

    it("looks up the types of the modules, also generic ones, and knows no generic parameter or protocol", () => {
      expect(layout("MyApp.Optional<MyApp.Session>")).toBeUndefined();
      expect(layout("Swift.Optional<MyApp.Session>").parts).toEqual([int(0, 8)]);
      expect(layout("Swift.Optional<MyApp.Box<Swift.Int>>").parts).toEqual([int(0, 8), int(8, 1)]);
      for (const type of ["A", "A.Element", "MyApp.Unknown", "MyApp.Box<A>", "Swift.Optional<A>", "(Swift.Int, A)"]) {
        expect(layoutOfTypeName(type, nominal)).toBeUndefined();
      }
    });
  });

  describe("optionalLayout() and enumLayout()", () => {
    it("passes an enum's payload as integers, then its tag", () => {
      const payload = enumLayout("MyApp.Payload", { size: 17, alignment: 8, extraInhabitants: 0 }, [
        { name: "ratio", payload: layout("Swift.Double") },
        { name: "pair", payload: layout("(Swift.Int, Swift.Int)") },
        { name: "none" },
      ]);
      expect(payload.parts).toEqual([int(0, 8), int(8, 8), int(16, 1)]);
      expect(optionalLayout(layout("Swift.Double")).parts).toEqual([int(0, 8), int(8, 1)]);
    });

    it("passes an enum without payload as its case's index, and one of a single case as nothing", () => {
      expect(
        enumLayout("MyApp.Color", { size: 1, alignment: 1, extraInhabitants: 253 }, [{ name: "red" }, { name: "green" }, { name: "blue" }]).parts,
      ).toEqual([int(0, 1)]);
      expect(enumLayout("MyApp.Only", { size: 0, alignment: 1, extraInhabitants: 0 }, [{ name: "only" }]).parts).toEqual([]);
    });

    it("passes an enum or Optional by address if a payload is passed by address", () => {
      expect(layout("Swift.Optional<Foundation.URL>").parts).toBeUndefined();
      expect(layout("(Swift.Int, Foundation.URL)").parts).toBeUndefined();
    });
  });

  describe("lowerParts()", () => {
    it("keeps the parts of different 8-byte chunks and floating-point parts apart", () => {
      expect(lowered("MyApp.Mixed")).toEqual([float(0, 8), int(8, 8)]);
      expect(lowered("(Swift.Float, Swift.Float)")).toEqual([float(0, 4), float(4, 4)]);
      expect(lowered("(Swift.Int8, Swift.Float)")).toEqual([int(0, 1), float(4, 4)]);
      expect(lowered("MyApp.Five")).toHaveLength(5);
    });

    it("merges integer parts in the same 8-byte chunk into one, the smallest aligned unit that covers them", () => {
      expect(lowered("MyApp.Pair32")).toEqual([int(0, 8)]);
      expect(lowered("(Swift.Int8, Swift.Int8, Swift.Float)")).toEqual([int(0, 2), float(4, 4)]);
      expect(lowered("Swift.Optional<Swift.Int32>")).toEqual([int(0, 8)]);
      expect(lowered("(Swift.Int32, Swift.Int8, Swift.Int)")).toEqual([int(0, 8), int(8, 8)]);
      // 8 Int32 in 4 chunks: 4 parts, so passed in registers
      expect(lowered(`(${Array(8).fill("Swift.Int32").join(", ")})`)).toHaveLength(4);
    });
  });
});
