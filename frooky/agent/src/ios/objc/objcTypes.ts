import type { NativeArgSlot } from "../../gum/nativeFloatArgs";
import { planArgSlots } from "../../gum/nativeFloatArgs";
import { parseNativeFridaType } from "../../native/decoders/nativeFridaType";
import { importedCKindOf } from "../swift/swiftBridgeWorkarounds";

export type ObjcValueKind =
  | { kind: "object" | "objectPointer" | "class" | "selector" | "block" | "unsupported" }
  | { kind: "c"; cType: string; floatType?: "float" | "double" };

// Foundation and CoreGraphics C type aliases on 64-bit iOS.
const C_TYPE_ALIASES: Record<string, string> = {
  // C bool on arm64.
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

export function normalizeObjcType(type: string): string {
  return type
    .replace(/\b(const|__strong|__weak|__unsafe_unretained|__autoreleasing|_Nullable|_Nonnull|__nullable|__nonnull|nullable|nonnull)\b/g, "")
    .replace(/\s*<\s*/g, "<")
    .replace(/\s*>/g, ">")
    .replace(/\s*(\*+)\s*/g, " $1")
    .replace(/\s+/g, " ")
    .trim();
}

// The integer type of a C enum or option set of Apple's.
export function enumCType(name: string): string | undefined {
  const kind = importedCKindOf(`__C.${name}`);
  return kind?.includes("int") ? kind : undefined;
}

function cTypeOf(base: string, stars: string): string | undefined {
  const cBase = C_TYPE_ALIASES[base] ?? enumCType(base) ?? base;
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
  // Fall back to raw C decoding for typedefs (e.g. SecKeyRef) and enums (e.g. NSComparisonResult).
  return { kind: "c", cType: normalized };
}

// The C type whose size an argument has.
function argCType(type: string): string {
  const valueKind = objcValueKind(type);
  return valueKind.kind === "c" ? valueKind.cType : "void *";
}

// Where the arguments of a method are, without `self` and `_cmd`, which take the first two registers.
export function planMethodArgSlots(encodedArgTypes: readonly string[]): NativeArgSlot[] {
  return planArgSlots(["void *", "void *", ...encodedArgTypes.map(argCType)].map((type) => ({ type }))).slice(2);
}

export function argSlotType(type: string): string {
  const valueKind = objcValueKind(type);
  return valueKind.kind === "c" && valueKind.floatType ? valueKind.floatType : "void *";
}
