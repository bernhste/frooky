import type { DecodedErrno } from "../../shared/decoders/decodedValue";
import { logger } from "../../shared/logger";
import { parseNativeFridaType } from "./nativeFridaType";

// Errno values 1..34 match on Linux and Darwin except 11.
const COMMON_ERRNO_NAMES: Record<number, string> = {
  1: "EPERM",
  2: "ENOENT",
  3: "ESRCH",
  4: "EINTR",
  5: "EIO",
  6: "ENXIO",
  7: "E2BIG",
  8: "ENOEXEC",
  9: "EBADF",
  10: "ECHILD",
  12: "ENOMEM",
  13: "EACCES",
  14: "EFAULT",
  15: "ENOTBLK",
  16: "EBUSY",
  17: "EEXIST",
  18: "EXDEV",
  19: "ENODEV",
  20: "ENOTDIR",
  21: "EISDIR",
  22: "EINVAL",
  23: "ENFILE",
  24: "EMFILE",
  25: "ENOTTY",
  26: "ETXTBSY",
  27: "EFBIG",
  28: "ENOSPC",
  29: "ESPIPE",
  30: "EROFS",
  31: "EMLINK",
  32: "EPIPE",
  33: "EDOM",
  34: "ERANGE",
};

const LINUX_ERRNO_NAMES: Record<number, string> = {
  ...COMMON_ERRNO_NAMES,
  11: "EAGAIN",
  35: "EDEADLK",
  36: "ENAMETOOLONG",
  37: "ENOLCK",
  38: "ENOSYS",
  39: "ENOTEMPTY",
  40: "ELOOP",
  61: "ENODATA",
  62: "ETIME",
  75: "EOVERFLOW",
  84: "EILSEQ",
  88: "ENOTSOCK",
  89: "EDESTADDRREQ",
  90: "EMSGSIZE",
  91: "EPROTOTYPE",
  92: "ENOPROTOOPT",
  93: "EPROTONOSUPPORT",
  94: "ESOCKTNOSUPPORT",
  95: "EOPNOTSUPP",
  96: "EPFNOSUPPORT",
  97: "EAFNOSUPPORT",
  98: "EADDRINUSE",
  99: "EADDRNOTAVAIL",
  100: "ENETDOWN",
  101: "ENETUNREACH",
  102: "ENETRESET",
  103: "ECONNABORTED",
  104: "ECONNRESET",
  105: "ENOBUFS",
  106: "EISCONN",
  107: "ENOTCONN",
  108: "ESHUTDOWN",
  109: "ETOOMANYREFS",
  110: "ETIMEDOUT",
  111: "ECONNREFUSED",
  112: "EHOSTDOWN",
  113: "EHOSTUNREACH",
  114: "EALREADY",
  115: "EINPROGRESS",
  122: "EDQUOT",
  125: "ECANCELED",
};

const DARWIN_ERRNO_NAMES: Record<number, string> = {
  ...COMMON_ERRNO_NAMES,
  11: "EDEADLK",
  35: "EAGAIN",
  36: "EINPROGRESS",
  37: "EALREADY",
  38: "ENOTSOCK",
  39: "EDESTADDRREQ",
  40: "EMSGSIZE",
  41: "EPROTOTYPE",
  42: "ENOPROTOOPT",
  43: "EPROTONOSUPPORT",
  44: "ESOCKTNOSUPPORT",
  45: "ENOTSUP",
  46: "EPFNOSUPPORT",
  47: "EAFNOSUPPORT",
  48: "EADDRINUSE",
  49: "EADDRNOTAVAIL",
  50: "ENETDOWN",
  51: "ENETUNREACH",
  52: "ENETRESET",
  53: "ECONNABORTED",
  54: "ECONNRESET",
  55: "ENOBUFS",
  56: "EISCONN",
  57: "ENOTCONN",
  58: "ESHUTDOWN",
  59: "ETOOMANYREFS",
  60: "ETIMEDOUT",
  61: "ECONNREFUSED",
  62: "ELOOP",
  63: "ENAMETOOLONG",
  64: "EHOSTDOWN",
  65: "EHOSTUNREACH",
  66: "ENOTEMPTY",
  69: "EDQUOT",
  70: "ESTALE",
  77: "ENOLCK",
  78: "ENOSYS",
};

export function errnoName(errno: number, platform: string = Process.platform): string | null {
  return (platform === "darwin" ? DARWIN_ERRNO_NAMES : LINUX_ERRNO_NAMES)[errno] ?? null;
}

let strerror: NativeFunction<NativePointer, [number]> | null = null;

function errnoMessage(errno: number): string | null {
  try {
    strerror ??= new NativeFunction(Module.getGlobalExportByName("strerror"), "pointer", ["int"]);
    return strerror(errno).readUtf8String();
  } catch (e) {
    logger.debug(`strerror(${errno}) failed: ${e}`);
    return null;
  }
}

const TYPES_64_BIT = new Set(["int64", "uint64", "long", "ulong", "size_t", "ssize_t"]);
// The return register of these types doesn't hold their value.
const TYPES_WITHOUT_ERROR = new Set(["void", "float", "double"]);

export type ErrnoReader = (returnValue: NativePointer, errno: number) => DecodedErrno | null;

// A function only sets errno if it returns an error: -1 in the size of its return type, or NULL for a pointer.
export function errnoReader(returnType: string): ErrnoReader {
  const fridaType = parseNativeFridaType(returnType);
  const isPointer = returnType.includes("*");
  if (typeof fridaType === "string" && TYPES_WITHOUT_ERROR.has(fridaType)) return () => null;
  const is64Bit = Process.pointerSize === 8 && (isPointer || (typeof fridaType === "string" && TYPES_64_BIT.has(fridaType)));
  const minusOne = ptr(is64Bit ? "0xffffffffffffffff" : "0xffffffff");
  return (returnValue, errno) => {
    const failed = returnValue.and(minusOne).equals(minusOne) || (isPointer && returnValue.isNull());
    return failed ? { number: errno, name: errnoName(errno), message: errnoMessage(errno) } : null;
  };
}
