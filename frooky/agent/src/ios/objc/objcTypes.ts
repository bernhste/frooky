import { parseNativeFridaType } from "../../native/decoders/nativeFridaType";

// How a value of an Objective-C type is decoded:
// - object: an object, e.g. `id` or `NSString *`
// - objectPointer: a pointer to an object, e.g. an `NSError **` out parameter
// - class, selector, block: `Class`, `SEL` and a block
// - unsupported: a struct, union, array or bit field passed by value
// - c: a C value, e.g. `int`, `BOOL` or `const char *`, decoded by the native decoders as `cType`
export type ObjcValueKind =
  | { kind: "object" | "objectPointer" | "class" | "selector" | "block" | "unsupported" }
  | { kind: "c"; cType: string; floatType?: "float" | "double" };

// Foundation and CoreGraphics names of C types on 64-bit iOS
const C_TYPE_ALIASES: Record<string, string> = {
  // a C `bool` on arm64
  BOOL: "bool",
  Boolean: "uint8",
  NSInteger: "long",
  NSUInteger: "unsigned long",
  CGFloat: "double",
  NSTimeInterval: "double",
  CFTimeInterval: "double",
  CFIndex: "long",
  OSStatus: "int32",
  unichar: "uint16",
  UniChar: "uint16",
  SInt8: "int8",
  UInt8: "uint8",
  SInt16: "int16",
  UInt16: "uint16",
  SInt32: "int32",
  UInt32: "uint32",
  SInt64: "int64",
  UInt64: "uint64",
  NSStringEncoding: "unsigned long",
};

// e.g. `const NSString*` -> `NSString *`, `NSError**` -> `NSError **`, `id <NSCopying>` -> `id<NSCopying>`
export function normalizeObjcType(type: string): string {
  return type
    .replace(/\b(const|__strong|__weak|__unsafe_unretained|__autoreleasing|_Nullable|_Nonnull|__nullable|__nonnull|nullable|nonnull)\b/g, "")
    .replace(/\s*<\s*/g, "<")
    .replace(/\s*>/g, ">")
    .replace(/\s*(\*+)\s*/g, " $1")
    .replace(/\s+/g, " ")
    .trim();
}

// `type` with its C type aliases replaced, or undefined if it isn't a C type, e.g. `NSInteger *` -> `long *`
function cTypeOf(base: string, stars: string): string | undefined {
  const cBase = C_TYPE_ALIASES[base] ?? base;
  if (cBase === "void" || parseNativeFridaType(cBase) !== undefined || /^(struct|union|enum) /.test(cBase)) {
    return stars ? `${cBase} ${stars}` : cBase;
  }
  return undefined;
}

export function objcValueKind(type: string): ObjcValueKind {
  const normalized = normalizeObjcType(type);
  if (normalized === "Class") return { kind: "class" };
  if (normalized === "SEL") return { kind: "selector" };
  if (normalized === "block" || normalized.includes("(^")) return { kind: "block" };
  // a pointer to a struct is a C pointer
  if (/^(struct|union) [^*]*$/.test(normalized) || ["array", "bitfield", "unknown"].includes(normalized)) return { kind: "unsupported" };

  const [, base, stars = ""] = /^(.*?)(?: (\*+))?$/.exec(normalized)!;
  const cType = cTypeOf(base, stars);
  if (cType !== undefined) {
    const floatType = cType === "float" || cType === "double" ? cType : undefined;
    return floatType ? { kind: "c", cType, floatType } : { kind: "c", cType };
  }

  const isObjectName = base === "id" || base === "instancetype" || base.startsWith("id<") || /^[A-Za-z_]\w*(<.*>)?$/.test(base);
  if (isObjectName) {
    const depth = stars.length + (base === "id" || base === "instancetype" || base.startsWith("id<") ? 1 : 0);
    if (depth === 1) return { kind: "object" };
    if (depth === 2) return { kind: "objectPointer" };
  }
  // e.g. a typedef such as `SecKeyRef` or an enum such as `NSComparisonResult`, decoded as its raw value
  return { kind: "c", cType: normalized };
}

// The type that native/hook/nativeFloatArgs.ts plans the registers of a value with: `float` or `double`, else a
// pointer-sized integer
export function argSlotType(type: string): string {
  const valueKind = objcValueKind(type);
  return valueKind.kind === "c" && valueKind.floatType ? valueKind.floatType : "void *";
}
