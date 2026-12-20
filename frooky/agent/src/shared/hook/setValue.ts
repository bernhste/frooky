import { Param, RetType } from "../decoders/decodable";
import { SetBytes, SetValue } from "../frookySettings";
import { logger } from "../logger";
import { logTypeName } from "../logTypeName";
import { base64ToBytes, previewValue } from "../utils";

// A `set` that the hook kind or the declared type can't write. The hook is installed and records, without changing.
export class SetNotSupported extends Error {}

export function setNotSupported(type: string, set: SetValue, reason: string): SetNotSupported {
  return new SetNotSupported(`can't set ${type} to ${previewValue(set)}: ${reason}`);
}

export function isSetBytes(set: SetValue): set is SetBytes {
  if (set === null || typeof set !== "object" || Array.isArray(set)) return false;
  const keys = Object.keys(set);
  if (keys.length !== 1) return false;
  return (keys[0] === "hex" || keys[0] === "base64") && typeof (set as Record<string, unknown>)[keys[0]] === "string";
}

export function setBytes(set: SetBytes): Uint8Array {
  if ("base64" in set) return base64ToBytes(set.base64);
  // Accepts `0f23`, `0x0f23` and `x0f23`.
  const hex = set.hex.replace(/\s+/g, "").replace(/^0?[xX]/, "");
  if (hex.length % 2 !== 0) throw new Error(`hex has an odd number of digits: ${previewValue(set.hex)}`);
  if (!/^[0-9a-fA-F]*$/.test(hex)) throw new Error(`hex has a character that isn't a hex digit: ${previewValue(set.hex)}`);
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.substr(i * 2, 2), 16);
  return bytes;
}

export function isSetMap(set: SetValue): set is { [field: string]: SetValue } {
  return set !== null && typeof set === "object" && !Array.isArray(set) && !isSetBytes(set);
}

// A `set` a hook kind can't do: the hook records the call unchanged, so it never changes values silently.
export function warnSetNotSupported(target: string, kind: string, params: Param[] | undefined, returns: RetType | undefined): void {
  const names = (params ?? [])
    .filter((param) => param.settings.set !== undefined)
    .map((param) => `the parameter '${logTypeName(param.type)}${param.name ? ` ${param.name}` : ""}'`);
  if (returns?.settings.set !== undefined) names.push("the return value");
  if (names.length === 0) return;
  logger.warn(`${target}: 'set' on ${names.join(", ")} is ignored, because ${kind} hooks can't change values yet. The hook records the call.`);
}
