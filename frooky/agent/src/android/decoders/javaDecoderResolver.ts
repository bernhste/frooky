import type Java from "frida-java-bridge";
import type { Decoder } from "../../shared/decoders/baseDecoder";
import type { Decodable } from "../../shared/decoders/decodable";
import type { DecoderResolver } from "../../shared/decoders/decoderResolver";
import type { JavaDecoderName } from "../../shared/frookySettings";
import { JAVA_STRING } from "../jni";
import { ArrayDecoder } from "./builtin/ArrayDecoder";
import { Base64Decoder } from "./builtin/Base64Decoder";
import { ByteArrayDecoder } from "./builtin/ByteArrayDecoder";
import { ConstantsDecoder } from "./builtin/ConstantsDecoder";
import { BitmaskDecoder } from "./builtin/BitmaskDecoder";
import { GetterDecoder } from "./builtin/GetterDecoder";
import { HashCodeDecoder } from "./builtin/HashCodeDecoder";
import { HexDecoder } from "./builtin/HexDecoder";
import { OverrideDecoder } from "./builtin/OverrideDecoder";
import { PrimitiveDecoder } from "./builtin/PrimitiveDecoder";
import { ReferenceTypeDecoder } from "./builtin/ReferenceTypeDecoder";
import { StringDecoder } from "./builtin/StringDecoder";

export type DecoderConstructor = { new (decodable: Decodable): Decoder<Java.Wrapper> };

// Lazy to break circular import: GetterDecoder imports this module via decodeGetterValues().
let customDecoderRegistry: Record<JavaDecoderName, DecoderConstructor> | undefined;
function getCustomDecoderRegistry(): Record<JavaDecoderName, DecoderConstructor> {
  return (customDecoderRegistry ??= {
    string: StringDecoder,
    base64: Base64Decoder,
    hex: HexDecoder,
    hashCode: HashCodeDecoder,
    constant: ConstantsDecoder,
    bitmask: BitmaskDecoder,
    getters: GetterDecoder,
  });
}

export const JAVA_PRIMITIVE_TYPES = new Set(["int", "long", "short", "byte", "char", "boolean", "float", "double"]);

function resolveTypeDecoder(decodable: Decodable): Decoder<Java.Wrapper> {
  if (decodable.type === "[B") {
    return new ByteArrayDecoder(decodable);
  } else if (decodable.type.startsWith("[")) {
    return new ArrayDecoder(decodable);
  } else if (JAVA_PRIMITIVE_TYPES.has(decodable.type) || decodable.type === "void" || decodable.type === JAVA_STRING) {
    // Frida unwraps java.lang.String to a JS string.
    return new PrimitiveDecoder(decodable);
  } else {
    return new ReferenceTypeDecoder(decodable);
  }
}

export const JavaDecoderResolver: DecoderResolver<Java.Wrapper> = {
  resolveDecoder(decodable: Decodable): Decoder<Java.Wrapper> {
    if (decodable.settings.decoder) {
      const CustomDecoderClass = getCustomDecoderRegistry()[decodable.settings.decoder as JavaDecoderName];
      if (!CustomDecoderClass) {
        throw new Error(`Unknown custom decoder: "${decodable.settings.decoder}"`);
      }
      return new OverrideDecoder(decodable, new CustomDecoderClass(decodable), resolveTypeDecoder(decodable));
    }
    return resolveTypeDecoder(decodable);
  },
};
