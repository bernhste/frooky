const SIGN_BIT_64 = uint64("0x8000000000000000");
const LOW_63_BITS = int64("0x7fffffffffffffff");

export function javaBits(value: unknown, type: string): UInt64 | undefined {
  if (type === "char" && typeof value === "string" && value.length === 1) return uint64(value.charCodeAt(0));
  const n = Number(String(value));
  if (!Number.isInteger(n)) return undefined;
  switch (type) {
    case "byte":
      return uint64(n & 0xff);
    case "short":
    case "char":
      return uint64(n & 0xffff);
    case "long": {
      // Longs beyond 2^53 arrive as Int64 or string; Int64 preserves all 64 bits.
      const long = int64(String(value));
      const low = uint64(long.and(LOW_63_BITS).toString());
      return long.compare(0) < 0 ? low.add(SIGN_BIT_64) : low;
    }
    default:
      return uint64(n >>> 0);
  }
}

export function javaFloatBits(value: unknown, type: string): UInt64 | undefined {
  if (typeof value !== "number") return undefined;
  const view = new DataView(new ArrayBuffer(8));
  if (type === "float") {
    view.setFloat32(0, value);
    return uint64(view.getUint32(0));
  }
  if (type === "double") {
    view.setFloat64(0, value);
    return uint64(view.getBigUint64(0).toString());
  }
  return undefined;
}
