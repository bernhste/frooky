import { ArgFilter, ArgFilterCondition } from "../frookySettings";

// Whether a call with this decoded argument is recorded.
export type ArgMatcher = (decodedValue: unknown) => boolean;

type Scalar = string | number | boolean;

const DECIMAL_NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

export function compileArgFilter(filter: ArgFilter): ArgMatcher {
  const negated = "not" in filter;
  const matchesScalar = compileCondition(negated ? filter.not : filter);
  return (decodedValue) => scalarsOf(decodedValue).some(matchesScalar) !== negated;
}

export function compileCondition(condition: ArgFilterCondition): (value: Scalar) => boolean {
  if ("equals" in condition) {
    const expected = String(condition.equals);
    return (value) => String(value) === expected;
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
    const number = asNumber(value);
    return number >= min && number <= max;
  };
}

// Decoders return 64-bit integers as decimal text.
function asNumber(value: Scalar): number {
  if (typeof value === "number") return value;
  return typeof value === "string" && DECIMAL_NUMBER.test(value) ? Number(value) : NaN;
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
