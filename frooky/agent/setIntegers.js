// Keeps the large integers of `set` exact, as frooky/runner/set_values.py does on the host, which explains it.
// tests/host/unit/runner/test_set_values.py compares the two.

import { CORE_SCHEMA, intCoreTag, load } from "js-yaml";

const NAMED_VALUES = ["constant", "bitmask"];

const exactIntTag = {
  ...intCoreTag,
  resolve(source, ...args) {
    const value = intCoreTag.resolve(source, ...args);
    if (typeof value !== "number" || Number.isSafeInteger(value)) return value;
    const digits = BigInt(source.replace(/^[-+]/, ""));
    return source.startsWith("-") ? -digits : digits;
  },
};

function markLargeIntegers(value, inSet = false, parent = "") {
  if (typeof value === "bigint") return inSet ? { $integer: value.toString() } : Number(value);
  if (Array.isArray(value)) return value.map((item) => markLargeIntegers(item, inSet));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, markLargeIntegers(item, inSet || (key === "set" && !NAMED_VALUES.includes(parent)), key)]),
  );
}

export function loadYaml(content) {
  return markLargeIntegers(load(content, { schema: CORE_SCHEMA.withTags(exactIntTag) }));
}
