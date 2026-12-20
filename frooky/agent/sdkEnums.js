// Replaces Apple's enums in a hook file by their names and values, as frooky/runner/sdk_enums.py does on the host, which
// explains it. tests/host/unit/runner/test_sdk_enums.py compares the two.

import fs from "fs";

const DECODERS = ["constant", "bitmask"];

let table;

function findEnum(name, onlyApples = false) {
  table ??= JSON.parse(fs.readFileSync(new URL("../ios-enums.json", import.meta.url), "utf8"));
  const parts = name.replace(/\?+$/, "").split(".");
  for (let start = 0; start < Math.min(2, parts.length); start++) {
    const cName = parts.slice(start).join("");
    const candidates = onlyApples && parts.length - start === 1 ? [cName] : [cName, `NS${cName}`];
    const found = candidates.find((candidate) => Object.hasOwn(table.enums, candidate));
    if (found) return found;
  }
  return undefined;
}

const typeOf = (param) => (typeof param === "string" ? param : Array.isArray(param) ? param[0] : param.type);

function settingsOf(value) {
  if (Array.isArray(value)) return typeof value.at(-1) === "object" ? value.at(-1) : {};
  if (typeof value !== "object") return {};
  return value.settings ?? ("type" in value ? {} : value);
}

function resolveDecoder(settings, type) {
  const { decoder } = settings;
  const isBare = DECODERS.includes(decoder);
  const name = isBare ? decoder : typeof decoder === "object" ? Object.keys(decoder)[0] : undefined;
  const wanted = isBare ? type : decoder?.[name]?.enum;
  if (typeof wanted !== "string") return;
  const found = findEnum(wanted);
  if (!found) throw new Error(`'${wanted}' is no enum of Apple's, write its names and values instead, e.g. { ${name}: { NAME: 1 } }`);
  settings.decoder = { [name]: table.enums[found] };
}

function withDefaultDecoder(param, ownTypes) {
  const found = Object.hasOwn(ownTypes, typeOf(param)) ? undefined : findEnum(typeOf(param), true);
  if (!found || "decoder" in settingsOf(param)) return param;
  const decoder = { [table.options.includes(found) ? "bitmask" : "constant"]: table.enums[found] };
  const settings = { ...settingsOf(param), decoder };
  if (typeof param === "string") return [param, settings];
  return Array.isArray(param) ? [...param.filter((item) => typeof item === "string"), settings] : { ...param, settings };
}

export function resolveEnums(config) {
  for (const collection of config.hookCollections) {
    if ("javaClass" in collection) continue;
    const ownTypes = ("module" in collection && config.types) || {};
    for (const hook of collection.hooks) {
      for (const param of hook.params ?? []) resolveDecoder(settingsOf(param), typeOf(param));
      resolveDecoder(settingsOf(hook.returns ?? {}), "");
      if (hook.params) hook.params = hook.params.map((param) => withDefaultDecoder(param, ownTypes));
      if (hook.returns && "module" in collection) hook.returns = withDefaultDecoder(hook.returns, ownTypes);
    }
  }
  return config;
}
