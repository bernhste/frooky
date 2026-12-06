import type { SwiftValue } from "../swiftArgLocator";
import { Decoder } from "../../../shared/decoders/baseDecoder";
import { Decodable } from "../../../shared/decoders/decodable";
import { DecoderResolver } from "../../../shared/decoders/decoderResolver";
import { SwiftDecoderName } from "../../../shared/frookySettings";
import { SWIFT_PRIMITIVE_READERS, SwiftFallbackDecoder, SwiftObjcObjectDecoder, SwiftPrimitiveDecoder, SwiftStringDecoder } from "./swiftDecoders";

const CUSTOM_DECODERS: Record<SwiftDecoderName, new (decodable: Decodable) => Decoder<SwiftValue>> = {
  string: SwiftStringDecoder,
};

// e.g. `String` -> `Swift.String`: types of the standard library can be declared without their module
function qualifySwiftType(type: string): string {
  const trimmed = type.trim();
  return trimmed.includes(".") ? trimmed : `Swift.${trimmed}`;
}

// Picks the decoder of a value: the one of its `decoder:`, else by its declared type or the type in the method's symbol
export const SwiftDecoderResolver: DecoderResolver<SwiftValue> = {
  resolveDecoder(decodable: Decodable): Decoder<SwiftValue> {
    const decoder = decodable.settings.decoder;
    if (decoder !== undefined) {
      const CustomDecoder = CUSTOM_DECODERS[decoder as SwiftDecoderName];
      if (!CustomDecoder) throw new Error(`Unknown decoder of Swift hooks: "${decoder}"`);
      return new CustomDecoder(decodable);
    }
    const type = qualifySwiftType(decodable.type);
    // a Character is a String
    if (type === "Swift.String" || type === "Swift.Character") return new SwiftStringDecoder(decodable);
    if (type in SWIFT_PRIMITIVE_READERS) return new SwiftPrimitiveDecoder({ ...decodable, type });
    // an Optional of an Objective-C class is its reference, null for nil
    if (type.startsWith("__C.") || type.startsWith("Swift.Optional<__C.")) return new SwiftObjcObjectDecoder(decodable);
    return new SwiftFallbackDecoder(decodable);
  },
};
