import { NativeDecoderResolver } from "../../../native/decoders/nativeDecoderResolver";
import { NativeFallbackDecoder } from "../../../native/decoders/nativeFallbackDecoder";
import { Decoder } from "../../../shared/decoders/baseDecoder";
import { Decodable } from "../../../shared/decoders/decodable";
import { DecoderResolver } from "../../../shared/decoders/decoderResolver";
import { ObjcDecoderName } from "../../../shared/frookySettings";
import { objcValueKind } from "../objcTypes";
import {
  ObjcBase64Decoder,
  ObjcClassDecoder,
  ObjcDescriptionDecoder,
  ObjcHexDecoder,
  ObjcObjectDecoder,
  ObjcObjectPointerDecoder,
  ObjcSelectorDecoder,
  ObjcUnsupportedDecoder,
} from "./objcObjectDecoder";

type ObjcDecoderConstructor = new (decodable: Decodable) => Decoder<NativePointer>;

// `decoder:` of an object; `constants` and `bitmask` only take integers
const OBJECT_DECODERS: Partial<Record<ObjcDecoderName, ObjcDecoderConstructor>> = {
  string: ObjcDescriptionDecoder,
  hex: ObjcHexDecoder,
  base64: ObjcBase64Decoder,
};

// Picks the decoder of a value by its declared or type-encoded type, e.g. `NSString *` or `BOOL`, and its `decoder:`.
// A C value (e.g. `int`, `BOOL`, `const char *`) goes to the native decoders, with its C type.
export const ObjcDecoderResolver: DecoderResolver<NativePointer> = {
  resolveDecoder(decodable: Decodable): Decoder<NativePointer> {
    const valueKind = objcValueKind(decodable.type);
    const decoder = decodable.settings.decoder as ObjcDecoderName | undefined;

    if (valueKind.kind === "c") {
      return NativeDecoderResolver.resolveDecoder({ ...decodable, type: valueKind.cType });
    }
    if (decoder !== undefined) {
      const CustomDecoder = valueKind.kind === "object" ? OBJECT_DECODERS[decoder] : undefined;
      if (!CustomDecoder) throw new Error(`decoder '${decoder}' doesn't decode a value of type '${decodable.type}'`);
      return new CustomDecoder(decodable);
    }

    switch (valueKind.kind) {
      case "object":
        return new ObjcObjectDecoder(decodable);
      case "objectPointer":
        return new ObjcObjectPointerDecoder(decodable);
      case "selector":
        return new ObjcSelectorDecoder(decodable);
      case "class":
        return new ObjcClassDecoder(decodable);
      case "block":
        return new NativeFallbackDecoder(decodable);
      default:
        return new ObjcUnsupportedDecoder(decodable);
    }
  },
};
