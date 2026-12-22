import type { ArgFilter, ArgFilterCondition, ConstantValues } from "../frookySettings";

// Whether a call with this decoded argument is recorded.
export type ArgMatcher = (decodedValue: unknown) => boolean;

type Scalar = string | number | boolean;

const DECIMAL_NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
// What `decoder: hex` makes of a number, and an address.
const HEX_NUMBER = /^0x[0-9a-f]+$/i;

// With the constants of the argument's decoder, a number also matches the constant that has it, e.g. `1` the name of it.
export function compileArgFilter(filter: ArgFilter, constants: ConstantValues = {}): ArgMatcher {
  const negated = "not" in filter;
  const matchesScalar = compileCondition(negated ? filter.not : filter, constants);
  return (decodedValue) => scalarsOf(decodedValue).some(matchesScalar) !== negated;
}

export function compileCondition(condition: ArgFilterCondition, constants: ConstantValues = {}): (value: Scalar) => boolean {
  const named = (value: Scalar): Scalar => (typeof value === "string" && Object.hasOwn(constants, value) ? constants[value] : value);
  if ("equals" in condition) {
    const { equals } = condition;
    const expected = String(equals);
    if (typeof equals !== "number") return (value) => String(value) === expected;
    return (value) => String(value) === expected || isSameNumber(hexOrNumber(named(value)), equals);
  }
  if ("startsWith" in condition) {
    return (value) => String(value).startsWith(condition.startsWith);
  }
  if ("contains" in condition) {
    return (value) => String(value).includes(condition.contains);
  }
  if ("matches" in condition) {
    const regExp = new RegExp(condition.matches);
    return (value) => regExp.test(String(value));
  }
  const { min = -Infinity, max = Infinity } = condition;
  if (min > max) throw new Error(`min ${min} is greater than max ${max}`);
  return (value) => {
    const number = asNumber(named(value));
    return (number >= min || isFloatOf(number, min)) && (number <= max || isFloatOf(number, max));
  };
}

function hexOrNumber(value: Scalar): number {
  if (typeof value === "number") return value;
  return typeof value === "string" && HEX_NUMBER.test(value) ? Number(value) : NaN;
}

// Decoders return 64-bit integers as decimal text.
function asNumber(value: Scalar): number {
  return typeof value === "string" && DECIMAL_NUMBER.test(value) ? Number(value) : hexOrNumber(value);
}

function isSameNumber(value: number, expected: number): boolean {
  return value === expected || isFloatOf(value, expected) || (is32Bit(value) && is32Bit(expected) && (value | 0) === (expected | 0));
}

// A 32-bit `float` of 3.14 holds 3.140000104904175.
function isFloatOf(value: number, decimal: number): boolean {
  return !Number.isInteger(decimal) && value === Math.fround(decimal);
}

// 32 bits are one number signed and another one unsigned, e.g. -1 and 0xffffffff.
function is32Bit(number: number): boolean {
  return Number.isInteger(number) && number >= -0x80000000 && number <= 0xffffffff;
}

// The value itself, or the elements of a list and the fields of an object, but not what these contain.
function scalarsOf(decodedValue: unknown): Scalar[] {
  const value = unwrapTyped(decodedValue);
  const candidates = typeof value === "object" && value !== null ? Object.values(value).map(unwrapTyped) : [value];
  return candidates.filter(isScalar);
}

function isScalar(value: unknown): value is Scalar {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

// Runtime-typed values, e.g. a java.lang.Object holding a String, are `{ type, value }`.
function unwrapTyped(value: unknown): unknown {
  while (typeof value === "object" && value !== null && "value" in value && "type" in value && typeof value.type === "string") {
    value = value.value;
  }
  return value;
}
