import type { SwiftValue } from "../swiftArgLocator";
import { Decoder } from "../../../shared/decoders/baseDecoder";
import { Decodable } from "../../../shared/decoders/decodable";
import { DecoderResolver } from "../../../shared/decoders/decoderResolver";
import { SwiftDecoderName } from "../../../shared/frookySettings";
import { swiftLayoutOf } from "../swiftRuntimeTypes";
import { SwiftLayout } from "../swiftTypeLayout";
import {
  SWIFT_PRIMITIVE_READERS,
  SwiftBase64Decoder,
  SwiftBitmaskDecoder,
  SwiftConstantsDecoder,
  SwiftDataStringDecoder,
  SwiftFallbackDecoder,
  SwiftHexDecoder,
  SwiftPrimitiveDecoder,
  SwiftStringDecoder,
  SwiftValueDecoder,
} from "./swiftDecoders";

function isDataLayout(layout: SwiftLayout): boolean {
  if (layout.shape.kind === "data") return true;
  return layout.shape.kind === "optional" && isDataLayout(layout.shape.wrapped);
}

function requireLayout(type: string, decoder: SwiftDecoderName): SwiftLayout {
  const layout = swiftLayoutOf(type);
  if (!layout) throw new Error(`decoder '${decoder}' doesn't decode a value of type '${type}'`);
  return layout;
}

const CUSTOM_DECODERS: Record<SwiftDecoderName, (decodable: Decodable, type: string) => Decoder<SwiftValue>> = {
  string: (decodable, type) => {
    const layout = swiftLayoutOf(type);
    return layout && isDataLayout(layout) ? new SwiftDataStringDecoder(decodable, layout) : new SwiftStringDecoder(decodable);
  },
  hex: (decodable, type) => new SwiftHexDecoder(decodable, requireLayout(type, "hex")),
  base64: (decodable, type) => new SwiftBase64Decoder(decodable, requireLayout(type, "base64")),
  constants: (decodable, type) => new SwiftConstantsDecoder(decodable, requireLayout(type, "constants")),
  bitmask: (decodable, type) => new SwiftBitmaskDecoder(decodable, requireLayout(type, "bitmask")),
};

// e.g. `String` -> `Swift.String`: types of the standard library can be declared without their module
function qualifySwiftType(type: string): string {
  const trimmed = type.trim();
  return /^[A-Za-z_]\w*$/.test(trimmed) ? `Swift.${trimmed}` : trimmed;
}

// Picks the decoder of a value: the one of its `decoder:`, else by its declared type or the type in the method's symbol
export const SwiftDecoderResolver: DecoderResolver<SwiftValue> = {
  resolveDecoder(decodable: Decodable): Decoder<SwiftValue> {
    const type = qualifySwiftType(decodable.type);
    const decoder = decodable.settings.decoder;
    if (decoder !== undefined) {
      const factory = CUSTOM_DECODERS[decoder as SwiftDecoderName];
      if (!factory) throw new Error(`Unknown decoder of Swift hooks: "${decoder}"`);
      return factory(decodable, type);
    }
    // a Character is a String
    if (type === "Swift.String" || type === "Swift.Character") return new SwiftStringDecoder(decodable);
    if (type in SWIFT_PRIMITIVE_READERS) return new SwiftPrimitiveDecoder({ ...decodable, type });
    const layout = swiftLayoutOf(type);
    return layout ? new SwiftValueDecoder(decodable, layout) : new SwiftFallbackDecoder(decodable);
  },
};
