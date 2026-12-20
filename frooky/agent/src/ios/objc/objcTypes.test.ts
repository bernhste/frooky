import { argSlotType, normalizeObjcType, objcValueKind, planMethodArgSlots } from "./objcTypes";

describe("normalizeObjcType", () => {
  it("drops qualifiers and nullability", () => {
    expect(normalizeObjcType("const NSString*")).toBe("NSString *");
    expect(normalizeObjcType("NSString * _Nullable")).toBe("NSString *");
    expect(normalizeObjcType("__autoreleasing NSError **")).toBe("NSError **");
  });

  it("puts one space before the stars and none in protocol lists", () => {
    expect(normalizeObjcType("NSError**")).toBe("NSError **");
    expect(normalizeObjcType("id <NSCopying>")).toBe("id<NSCopying>");
  });
});

describe("objcValueKind", () => {
  it("decodes objects and pointers to them", () => {
    expect(objcValueKind("NSString *")).toEqual({ kind: "object" });
    expect(objcValueKind("id")).toEqual({ kind: "object" });
    expect(objcValueKind("instancetype")).toEqual({ kind: "object" });
    expect(objcValueKind("id<NSCopying>")).toEqual({ kind: "object" });
    expect(objcValueKind("NSError **")).toEqual({ kind: "objectPointer" });
    expect(objcValueKind("id *")).toEqual({ kind: "objectPointer" });
  });

  it("decodes Foundation's C types as their C type", () => {
    expect(objcValueKind("BOOL")).toEqual({ kind: "c", cType: "bool" });
    expect(objcValueKind("NSInteger")).toEqual({ kind: "c", cType: "long" });
    expect(objcValueKind("NSUInteger")).toEqual({ kind: "c", cType: "unsigned long" });
    expect(objcValueKind("NSInteger *")).toEqual({ kind: "c", cType: "long *" });
    expect(objcValueKind("const char *")).toEqual({ kind: "c", cType: "char *" });
  });

  it("marks floating point types", () => {
    expect(objcValueKind("CGFloat")).toEqual({ kind: "c", cType: "double", floatType: "double" });
    expect(objcValueKind("float")).toEqual({ kind: "c", cType: "float", floatType: "float" });
  });

  it("decodes classes, selectors and blocks", () => {
    expect(objcValueKind("Class")).toEqual({ kind: "class" });
    expect(objcValueKind("SEL")).toEqual({ kind: "selector" });
    expect(objcValueKind("block")).toEqual({ kind: "block" });
    expect(objcValueKind("void (^)(NSData *)")).toEqual({ kind: "block" });
  });

  it("leaves structs passed by value undecoded, but decodes a pointer to one as a C pointer", () => {
    expect(objcValueKind("struct CGRect")).toEqual({ kind: "unsupported" });
    expect(objcValueKind("struct CGRect *")).toEqual({ kind: "c", cType: "struct CGRect *" });
  });

  it("decodes an enum of Apple's as its integer type", () => {
    expect(objcValueKind("NSComparisonResult")).toEqual({ kind: "c", cType: "int64" });
    expect(objcValueKind("CLAuthorizationStatus")).toEqual({ kind: "c", cType: "int32" });
  });

  it("decodes an unknown typedef or enum as its raw value", () => {
    expect(objcValueKind("MyAppMode")).toEqual({ kind: "c", cType: "MyAppMode" });
  });
});

describe("planMethodArgSlots()", () => {
  it("starts after self and _cmd, and packs the arguments on the stack by their size", () => {
    const places = planMethodArgSlots(["int", "CGFloat", "id", "int", "int", "int", "int", "BOOL", "int", "NSInteger"]).map((slot) =>
      slot.kind === "float" ? `fp${slot.fpIndex}` : `${slot.argIndex}${slot.kind === "stack" ? `+${slot.bitOffset / 8}` : ""}`,
    );
    expect(places).toEqual(["2", "fp0", "3", "4", "5", "6", "7", "8+0", "8+4", "9+0"]);
  });
});

describe("argSlotType", () => {
  it("plans floating point values in FP registers and everything else as pointers", () => {
    expect(argSlotType("CGFloat")).toBe("double");
    expect(argSlotType("float")).toBe("float");
    expect(argSlotType("NSString *")).toBe("void *");
    expect(argSlotType("NSInteger")).toBe("void *");
  });
});
