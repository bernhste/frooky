const FRIDA_FUNDAMENTAL_TYPES = [
  "void",
  "bool",
  "char",
  "uchar",
  "int8",
  "uint8",
  "int16",
  "uint16",
  "int32",
  "uint32",
  "int",
  "uint",
  "int64",
  "uint64",
  "long",
  "ulong",
  "size_t",
  "ssize_t",
  "float",
  "double",
] as const;

// References and IDs of JNI, which are pointers without a `*` in their name.
const JNI_POINTER_TYPES = new Set([
  ...["jobject", "jclass", "jstring", "jthrowable", "jweak", "jmethodid", "jfieldid", "jarray", "jobjectarray"],
  ...["jbooleanarray", "jbytearray", "jchararray", "jshortarray", "jintarray", "jlongarray", "jfloatarray", "jdoublearray"],
]);

const FRIDA_FUNDAMENTAL_TYPE_ALIASES: Record<string, FridaFundamentalType> = Object.fromEntries(
  [
    ["void", ["void"]],
    ["bool", ["bool", "_Bool", "boolean"]],
    ["char", ["char", "schar", "signed char"]],
    ["uchar", ["uchar", "unsigned char"]],
    ["int8", ["int8", "int8_t", "jbyte"]],
    ["uint8", ["uint8", "uint8_t", "jboolean"]],
    ["int16", ["int16", "int16_t", "short", "signed short", "short int", "signed short int", "jshort"]],
    ["uint16", ["uint16", "uint16_t", "ushort", "unsigned short", "unsigned short int", "jchar"]],
    ["int32", ["int32", "int32_t", "jint", "jsize"]],
    ["uint32", ["uint32", "uint32_t"]],
    ["int", ["int", "signed", "signed int"]],
    ["uint", ["uint", "unsigned", "unsigned int"]],
    ["int64", ["int64", "int64_t", "long long", "signed long long", "long long int", "llong", "jlong"]],
    ["uint64", ["uint64", "uint64_t", "unsigned long long", "unsigned long long int", "ullong"]],
    ["long", ["long", "signed long", "long int", "intptr_t", "ptrdiff_t", "off_t", "time_t"]],
    ["ulong", ["ulong", "unsigned long", "unsigned long int", "uintptr_t"]],
    ["size_t", ["size_t"]],
    ["ssize_t", ["ssize_t"]],
    ["float", ["float", "jfloat"]],
    ["double", ["double", "jdouble"]],
  ].flatMap(([fridaType, aliases]) => (aliases as string[]).map((alias) => [alias.toLowerCase(), fridaType as FridaFundamentalType])),
);

function createPointerType(normalizedType: string): FridaReferenceType | undefined {
  const starIndex = normalizedType.indexOf("*");
  const baseType = normalizedType.slice(0, starIndex).trim();
  const depth = normalizedType.length - starIndex;

  const pointee = FRIDA_FUNDAMENTAL_TYPE_ALIASES[baseType];
  if (!pointee) {
    return undefined;
  }

  return { pointee, depth };
}

// Maps a C type to a Frida NativeFunction type (https://frida.re/docs/javascript-api/#nativefunction).
export function parseNativeFridaType(type: string): FridaFundamentalType | FridaReferenceType | undefined {
  const normalized = type
    .trim()
    .toLowerCase()
    .replace(/\b(const|volatile)\b\s*/g, "")
    // Array parameters decay to pointers (e.g. char *[] -> char **).
    .replace(/\s*\[\s*\d*\s*\]/g, "*")
    .replace(/\s*\*\s*/g, "*")
    .replace(/\s+/g, " ")
    .trim();

  if (normalized.endsWith("*")) {
    return createPointerType(normalized);
  }
  if (JNI_POINTER_TYPES.has(normalized)) {
    return { pointee: "void", depth: 1 };
  }
  return FRIDA_FUNDAMENTAL_TYPE_ALIASES[normalized];
}

// The type a value is read and decoded as.
export function cTypeOf({ type, cType }: { type: string; cType?: string }): string {
  return cType ?? type;
}

export type FridaFundamentalType = (typeof FRIDA_FUNDAMENTAL_TYPES)[number];

export type FridaReferenceType = { pointee: FridaFundamentalType; depth: number };
