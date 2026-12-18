import { Param } from "../../shared/decoders/decodable";
import { DecodedValue } from "../../shared/decoders/decodedValue";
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

// Types as written in the hook file for `param`, else as in Java.
export function toJavaOutput(decoded: DecodedValue, param?: Param): DecodedValue {
  const type = param?.declaredType !== undefined && decoded.type === param.type ? param.declaredType : toJavaTypeName(decoded.type);
  return { ...decoded, type, value: decoded.type === CONTENT_VALUES ? decoded.value : withJavaTypes(decoded.value) };
}
