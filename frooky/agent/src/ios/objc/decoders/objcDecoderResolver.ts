import { NativeDecoderResolver } from "../../../native/decoders/nativeDecoderResolver";
import { NativeFallbackDecoder } from "../../../native/decoders/nativeFallbackDecoder";
import { Decoder } from "../../../shared/decoders/baseDecoder";
import { Decodable } from "../../../shared/decoders/decodable";
import { DecodedValue } from "../../../shared/decoders/decodedValue";
import { DecoderArgValues } from "../../../shared/decoders/decoderArgs";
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

// A C value under a Foundation name, e.g. `BOOL` or `NSInteger`: decoded by the native decoder of its C type, e.g.
// `bool` or `long`, and output with the name it was declared or type-encoded as
class ObjcCValueDecoder extends Decoder<NativePointer> {
  readonly decoderName: string;
  readonly description: string | undefined;

  private readonly native: Decoder<NativePointer>;

  constructor(decodable: Decodable, native: Decoder<NativePointer>) {
    super(decodable);
    this.native = native;
    this.decoderName = native.decoderName;
    this.description = native.description;
  }

  decode(value: NativePointer, args?: DecoderArgValues): DecodedValue {
    return { ...this.native.decode(value, args), type: this.type };
  }
}

// Picks the decoder of a value by its declared or type-encoded type, e.g. `NSString *` or `BOOL`, and its `decoder:`.
// A C value (e.g. `int`, `BOOL`, `const char *`) goes to the native decoders, with its C type.
export const ObjcDecoderResolver: DecoderResolver<NativePointer> = {
  resolveDecoder(decodable: Decodable): Decoder<NativePointer> {
    const valueKind = objcValueKind(decodable.type);
    const decoder = decodable.settings.decoder as ObjcDecoderName | undefined;

    if (valueKind.kind === "c") {
      const native = NativeDecoderResolver.resolveDecoder({ ...decodable, type: valueKind.cType });
      return valueKind.cType === decodable.type ? native : new ObjcCValueDecoder(decodable, native);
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
