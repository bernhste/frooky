import type { DecodedValue } from "../../shared/decoders/decodedValue";
import { toJavaTypeName } from "../../shared/inputParsing/inputJavaNames";
import { addEntry } from "../../shared/utils";

const DECODED_VALUE_KEYS = new Set(["type", "name", "value"]);
// Its columns are data of the app, e.g. ones named `type` and `value`, not decoded values.
const CONTENT_VALUES = "android.content.ContentValues";

function isDecodedValue(value: object): value is DecodedValue {
  return "value" in value && typeof (value as DecodedValue).type === "string" && Object.keys(value).every((key) => DECODED_VALUE_KEYS.has(key));
}

function withJavaTypes(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withJavaTypes);
  // Other objects, e.g. UInt64, serialize themselves.
  if (typeof value !== "object" || value === null || Object.getPrototypeOf(value) !== Object.prototype) return value;
  if (isDecodedValue(value)) return toJavaOutput(value);
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) addEntry(result, key, withJavaTypes(entry));
  return result;
}

export function toJavaOutput(decoded: DecodedValue): DecodedValue {
  // The value of `decoder: hashCode` is the object's class.
  if (decoded.hashCode !== undefined && typeof decoded.value === "string") {
    return { ...decoded, type: toJavaTypeName(decoded.type), value: toJavaTypeName(decoded.value) };
  }
  return { ...decoded, type: toJavaTypeName(decoded.type), value: decoded.type === CONTENT_VALUES ? decoded.value : withJavaTypes(decoded.value) };
}
