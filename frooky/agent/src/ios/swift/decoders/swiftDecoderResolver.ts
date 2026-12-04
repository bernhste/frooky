import type { RuntimeInstance } from "frida-swift-bridge/dist/lib/types.js";
import { Decoder } from "../../../shared/decoders/baseDecoder";
import { Decodable } from "../../../shared/decoders/decodable";
import { DecoderResolver } from "../../../shared/decoders/decoderResolver";
import { SwiftDecoderName } from "../../../shared/frookySettings";
import { SWIFT_PRIMITIVE_READERS, SwiftFallbackDecoder, SwiftObjcObjectDecoder, SwiftPrimitiveDecoder, SwiftStringDecoder } from "./swiftDecoders";

const CUSTOM_DECODERS: Record<SwiftDecoderName, new (decodable: Decodable) => Decoder<RuntimeInstance>> = {
  string: SwiftStringDecoder,
};

// e.g. `String` -> `Swift.String`: types of the standard library can be declared without their module
function qualifySwiftType(type: string): string {
  const trimmed = type.trim();
  return trimmed.includes(".") ? trimmed : `Swift.${trimmed}`;
}

// Picks the decoder of a value: the one of its `decoder:`, else by its declared type or the type in the method's symbol
export const SwiftDecoderResolver: DecoderResolver<RuntimeInstance> = {
  resolveDecoder(decodable: Decodable): Decoder<RuntimeInstance> {
    const decoder = decodable.settings.decoder;
    if (decoder !== undefined) {
      const CustomDecoder = CUSTOM_DECODERS[decoder as SwiftDecoderName];
      if (!CustomDecoder) throw new Error(`Unknown decoder of Swift hooks: "${decoder}"`);
      return new CustomDecoder(decodable);
    }
    const type = qualifySwiftType(decodable.type);
    if (type === "Swift.String") return new SwiftStringDecoder(decodable);
    if (type in SWIFT_PRIMITIVE_READERS) return new SwiftPrimitiveDecoder({ ...decodable, type });
    if (type.startsWith("__C.")) return new SwiftObjcObjectDecoder(decodable);
    return new SwiftFallbackDecoder(decodable);
  },
};
