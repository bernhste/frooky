import { NativeDecoderResolver } from "../../../native/decoders/nativeDecoderResolver";
import { NativeFallbackDecoder } from "../../../native/decoders/nativeFallbackDecoder";
import { Decoder } from "../../../shared/decoders/baseDecoder";
import { Decodable } from "../../../shared/decoders/decodable";
import { DecodedValue } from "../../../shared/decoders/decodedValue";
import { DecoderArgRole, DecoderArgValues } from "../../../shared/decoders/decoderArgs";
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

const OBJECT_DECODERS: Partial<Record<ObjcDecoderName, ObjcDecoderConstructor>> = {
  string: ObjcDescriptionDecoder,
  hex: ObjcHexDecoder,
  base64: ObjcBase64Decoder,
};

// Preserves the declared Foundation type name (e.g. BOOL, NSInteger) while delegating decoding to its C type.
class ObjcCValueDecoder extends Decoder<NativePointer> {
  readonly decoderName: string;
  readonly description: string | undefined;
  readonly sliceRoles: readonly DecoderArgRole[];

  private readonly native: Decoder<NativePointer>;

  constructor(decodable: Decodable, native: Decoder<NativePointer>) {
    super(decodable);
    this.native = native;
    this.decoderName = native.decoderName;
    this.description = native.description;
    this.sliceRoles = native.sliceRoles;
  }

  decode(value: NativePointer, args?: DecoderArgValues): DecodedValue {
    return { ...this.native.decode(value, args), type: this.type };
  }
}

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
