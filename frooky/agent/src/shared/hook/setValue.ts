import type { Param, RetType } from "../decoders/decodable";
import type { DecodedValue } from "../decoders/decodedValue";
import type { SetBytes, SetValue } from "../frookySettings";
import { logger } from "../logger";
import { logTypeName } from "../logTypeName";
import { base64ToBytes } from "../bytes";
import { errorMessage, previewValue } from "../utils";

// A `set` that the hook kind or the declared type can't write. The hook is installed and records, without changing.
export class SetNotSupported extends Error {}

export function describeSetError(e: unknown): string {
  return e instanceof SetNotSupported ? e.message : `failed to build the value: ${errorMessage(e)}`;
}

export function warnValueNotSet(target: string, what: string, reason: string): void {
  logger.warn(`${target}: ${what} ${reason}. The hook records the call without changing the value.`);
}

// `value` is what the app got, and `originalValue` what `set` replaced.
export function withSetValue<T extends DecodedValue>(decoded: T, setDecoded: DecodedValue | undefined): T {
  const { value, ...rest } = decoded;
  return { ...rest, originalValue: value, value: setDecoded?.value } as T;
}

export function setNotSupported(type: string, set: SetValue, reason: string): SetNotSupported {
  const preview = previewValue(set).replace(/\{"\$integer":"(-?\d+)"\}/g, "$1");
  return new SetNotSupported(`can't set ${type} to ${preview}: ${reason}`);
}

// An integer that a JavaScript number can't hold exactly. The host (frooky/runner/set_values.py) and the build of a
// standalone agent (setIntegers.js) send it as text.
type LargeInteger = { $integer: string };

function isLargeInteger(set: SetValue): set is LargeInteger {
  return set !== null && typeof set === "object" && !Array.isArray(set) && typeof (set as LargeInteger).$integer === "string";
}

export function isSetNumber(set: SetValue): set is number | LargeInteger {
  return typeof set === "number" || isLargeInteger(set);
}

export function setNumber(type: string, set: SetValue): number {
  if (!isSetNumber(set)) throw setNotSupported(type, set, "needs a number");
  return typeof set === "number" ? set : Number(set.$integer);
}

// The exact whole number of a `set`, or undefined.
export function wholeNumber(set: SetValue): bigint | undefined {
  if (isLargeInteger(set)) return BigInt(set.$integer);
  return Number.isInteger(set) ? BigInt(set as number) : undefined;
}

export function setInteger(type: string, set: SetValue, bits: number, signed: boolean): bigint {
  if (!isSetNumber(set)) throw setNotSupported(type, set, "needs a number");
  const value = wholeNumber(set);
  if (value === undefined) throw setNotSupported(type, set, "needs a whole number");
  const limit = 1n << BigInt(bits);
  // An unsigned 64-bit type also takes a negative number, e.g. -1 for all bits.
  const min = signed || bits === 64 ? -limit / 2n : 0n;
  const max = signed ? limit / 2n - 1n : limit - 1n;
  if (value < min || value > max) throw setNotSupported(type, set, `is out of the range ${min} to ${max}`);
  return value;
}

export function integerBits(value: bigint): NativePointer {
  return new NativePointer(`0x${BigInt.asUintN(64, value).toString(16)}`);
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
  return set !== null && typeof set === "object" && !Array.isArray(set) && !isSetBytes(set) && !isLargeInteger(set);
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
