// Replaces Apple's enums in a hook file by their names and values, as frooky/runner/sdk_enums.py does on the host.
// tests/host/unit/runner/test_sdk_enums.py compares the two.

import fs from "fs";

const DECODERS = ["constant", "bitmask"];

let enums;

function enumConstants(name) {
  enums ??= JSON.parse(fs.readFileSync(new URL("../ios-enums.json", import.meta.url), "utf8")).enums;
  const parts = name.split(".");
  for (let start = 0; start < Math.min(2, parts.length); start++) {
    const cName = parts.slice(start).join("");
    const found = [cName, `NS${cName}`].find((candidate) => Object.hasOwn(enums, candidate));
    if (found) return enums[found];
  }
  return undefined;
}

function typeAndSettings(value) {
  if (Array.isArray(value)) return typeof value.at(-1) === "object" ? [value[0], value.at(-1)] : [];
  if (typeof value !== "object") return [];
  return [value.type, value.settings ?? ("type" in value ? undefined : value)];
}

export function resolveEnums(config) {
  for (const collection of config.hookCollections) {
    if ("javaClass" in collection) continue;
    for (const hook of collection.hooks) {
      for (const value of [...(hook.params ?? []), hook.returns ?? ""]) {
        const [type, settings] = typeAndSettings(value);
        const decoder = settings?.decoder;
        const isBare = DECODERS.includes(decoder);
        const name = isBare ? decoder : typeof decoder === "object" ? Object.keys(decoder)[0] : undefined;
        const enumName = isBare ? String(type).replace(/\?+$/, "") : decoder?.[name]?.enum;
        if (typeof enumName !== "string") continue;
        const constants = enumConstants(enumName);
        if (!constants) throw new Error(`'${enumName}' is no enum of Apple's, write its names and values instead, e.g. { ${name}: { NAME: 1 } }`);
        settings.decoder = { [name]: constants };
      }
    }
  }
  return config;
}
