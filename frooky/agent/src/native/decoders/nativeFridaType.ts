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

const JNI_ID_TYPES = ["jmethodid", "jfieldid"];

// References and IDs of JNI, which are pointers without a `*` in their name.
const JNI_POINTER_TYPES = new Set([
  ...["jobject", "jclass", "jstring", "jthrowable", "jweak", "jarray", "jobjectarray", ...JNI_ID_TYPES],
  ...["jbooleanarray", "jbytearray", "jchararray", "jshortarray", "jintarray", "jlongarray", "jfloatarray", "jdoublearray"],
]);

// Also the names of POSIX that have the same size and sign on Android and iOS. Others differ, e.g. `mode_t` has 32 bits
// on Android and 16 on iOS, so a hook file says in `types` what they are.
const FRIDA_FUNDAMENTAL_TYPE_ALIASES: Record<string, FridaFundamentalType> = Object.fromEntries(
  [
    ["void", ["void"]],
    ["bool", ["bool", "_Bool", "boolean"]],
    ["char", ["char", "schar", "signed char"]],
    ["uchar", ["uchar", "unsigned char"]],
    ["int8", ["int8", "int8_t", "jbyte"]],
    ["uint8", ["uint8", "uint8_t", "jboolean"]],
    ["int16", ["int16", "int16_t", "short", "signed short", "short int", "signed short int", "jshort"]],
    ["uint16", ["uint16", "uint16_t", "ushort", "unsigned short", "unsigned short int", "jchar", "in_port_t"]],
    ["int32", ["int32", "int32_t", "jint", "jsize", "pid_t", "key_t"]],
    ["uint32", ["uint32", "uint32_t", "uid_t", "gid_t", "id_t", "socklen_t", "useconds_t", "nfds_t", "in_addr_t"]],
    ["int", ["int", "signed", "signed int"]],
    ["uint", ["uint", "unsigned", "unsigned int"]],
    ["int64", ["int64", "int64_t", "long long", "signed long long", "long long int", "llong", "jlong"]],
    ["uint64", ["uint64", "uint64_t", "unsigned long long", "unsigned long long int", "ullong", "ino_t"]],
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

// Plain `char` is unsigned in the ABI of Linux on arm64, i.e. on Android devices, and signed on x86_64 and Apple's
// platforms.
export function plainCharType(platform: string = Process.platform, arch: string = Process.arch): "char" | "uchar" {
  return platform === "linux" && arch === "arm64" ? "uchar" : "char";
}

export function isJniPointerType(type: string): boolean {
  return JNI_POINTER_TYPES.has(type.trim().toLowerCase());
}

export function isJniReferenceType(type: string): boolean {
  return isJniPointerType(type) && !JNI_ID_TYPES.includes(type.trim().toLowerCase());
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
  return normalized === "char" ? plainCharType() : FRIDA_FUNDAMENTAL_TYPE_ALIASES[normalized];
}

// frooky only supports 64-bit processes. A `void *` counts in bytes.
export const FUNDAMENTAL_TYPE_SIZES: Record<(typeof FRIDA_FUNDAMENTAL_TYPES)[number], number> = {
  ...{ void: 1, bool: 1, char: 1, uchar: 1, int8: 1, uint8: 1 },
  ...{ int16: 2, uint16: 2 },
  ...{ int: 4, uint: 4, int32: 4, uint32: 4, float: 4 },
  ...{ long: 8, ulong: 8, size_t: 8, ssize_t: 8, int64: 8, uint64: 8, double: 8 },
};

// The type a value is read and decoded as.
export function cTypeOf({ type, cType }: { type: string; cType?: string }): string {
  return cType ?? type;
}

export type FridaFundamentalType = (typeof FRIDA_FUNDAMENTAL_TYPES)[number];

export type FridaReferenceType = { pointee: FridaFundamentalType; depth: number };
