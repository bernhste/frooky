import { Decodable } from "../shared/decoders/decodable";
import { ConstantValues } from "../shared/frookySettings";
import { C_ENUM_CONSTANTS } from "./cEnumConstants";

const enumCache = new Map<string, ConstantValues | undefined>();

function parseEnum(name: string): ConstantValues | undefined {
  // Searched instead of split, as a hook file uses a few of the thousands of enums.
  const start = [" ", "|"].map((separator) => C_ENUM_CONSTANTS.indexOf(`\n${name}${separator}`)).find((index) => index !== -1);
  if (start === undefined) return undefined;
  const [head, ...items] = C_ENUM_CONSTANTS.slice(start + 1, C_ENUM_CONSTANTS.indexOf("\n", start + 1)).split(" ");
  const prefix = head.split("|").at(-1)!;
  const constants: ConstantValues = {};
  let next = 0;
  for (const item of items) {
    const [suffix, value] = item.split("=");
    const constant = value === undefined ? next : Number(value);
    constants[prefix + suffix] = constant;
    next = constant + 1;
  }
  return constants;
}

// The constants of a C enum or option set of the iOS SDK by its name in C, e.g. `NSURLRequestCachePolicy`, or in Swift,
// e.g. `URLRequest.CachePolicy`.
export function cEnumConstants(name: string): ConstantValues | undefined {
  if (!enumCache.has(name)) {
    const cName = name.replace(/\./g, "");
    enumCache.set(name, parseEnum(cName) ?? (name.includes(".") ? parseEnum(`NS${cName}`) : undefined));
  }
  return enumCache.get(name);
}

// Replaces `{ constant: { enum: LAPolicy } }` by the constants of the enum, and a bare `constant` by those of the
// value's own type, so that the decoders only see constants.
export function withEnumConstants(decodable: Decodable): Decodable {
  const { decoder, decoderOptions } = decodable.settings;
  if ((decoder !== "constant" && decoder !== "bitmask") || decoderOptions?.constants) return decodable;
  const type = decodable.type.replace(/^Swift\.Optional<(.*)>$/, "$1").replace(/^__C\./, "");
  const constants = cEnumConstants(decoderOptions?.enum ?? type);
  if (!constants) {
    throw new Error(
      decoderOptions?.enum !== undefined
        ? `frooky doesn't know the enum '${decoderOptions.enum}'. Write its names and values, e.g. { ${decoder}: { NAME: 1 } }`
        : `'${decodable.type}' is no C enum of the iOS SDK. Name the one the value is of, e.g. { ${decoder}: { enum: LAPolicy } }, or write the names and values, e.g. { ${decoder}: { NAME: 1 } }`,
    );
  }
  return { ...decodable, settings: { ...decodable.settings, decoderOptions: { constants } } };
}
