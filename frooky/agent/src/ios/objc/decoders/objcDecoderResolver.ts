import { NativeDecoderResolver } from "../../../native/decoders/nativeDecoderResolver";
import { NativeFallbackDecoder } from "../../../native/decoders/nativeFallbackDecoder";
import { NativeNamedTypeDecoder } from "../../../native/decoders/nativeNamedTypeDecoder";
import type { Decoder } from "../../../shared/decoders/baseDecoder";
import type { Decodable } from "../../../shared/decoders/decodable";
import type { DecoderResolver } from "../../../shared/decoders/decoderResolver";
import type { ObjcDecoderName } from "../../../shared/frookySettings";
import { objcValueKind } from "../objcTypes";
import {
  ObjcBase64Decoder,
  ObjcClassDecoder,
  ObjcDescriptionDecoder,
  ObjcHashCodeDecoder,
  ObjcHexDecoder,
  ObjcObjectDecoder,
  ObjcObjectPointerDecoder,
  ObjcSelectorDecoder,
  ObjcUnsupportedDecoder,
} from "./objcObjectDecoder";

type ObjcDecoderConstructor = new (decodable: Decodable) => Decoder<NativePointer>;

const OBJECT_DECODERS: Partial<Record<ObjcDecoderName, ObjcDecoderConstructor>> = {
  string: ObjcDescriptionDecoder,
  hex: ObjcHexDecoder,
  base64: ObjcBase64Decoder,
  hashCode: ObjcHashCodeDecoder,
};

export const ObjcDecoderResolver: DecoderResolver<NativePointer> = {
  resolveDecoder(decodable: Decodable): Decoder<NativePointer> {
    const valueKind = objcValueKind(decodable.type);
    const decoder = decodable.settings.decoder as ObjcDecoderName | undefined;

    if (valueKind.kind === "c") {
      const native = NativeDecoderResolver.resolveDecoder({ ...decodable, type: valueKind.cType });
      return valueKind.cType === decodable.type ? native : new NativeNamedTypeDecoder(decodable, native);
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
