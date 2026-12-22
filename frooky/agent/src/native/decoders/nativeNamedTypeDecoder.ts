import { Decoder } from "../../shared/decoders/baseDecoder";
import type { Decodable } from "../../shared/decoders/decodable";
import type { DecodedValue } from "../../shared/decoders/decodedValue";
import type { DecoderArgRole, DecoderArgValues } from "../../shared/decoders/decoderArgs";

// Decodes a value as its C type and shows the name it was declared with, e.g. `BOOL`, or `GLfloat` of `types`.
export class NativeNamedTypeDecoder extends Decoder<NativePointer> {
  readonly decoderName: string;
  override readonly description: string | undefined;
  override readonly sliceRoles: readonly DecoderArgRole[];
  override readonly isTerminatedText: boolean;

  constructor(
    decodable: Decodable,
    private readonly decoder: Decoder<NativePointer>,
  ) {
    super(decodable);
    this.decoderName = decoder.decoderName;
    this.description = decoder.description;
    this.sliceRoles = decoder.sliceRoles;
    this.isTerminatedText = decoder.isTerminatedText;
  }

  decode(value: NativePointer, args?: DecoderArgValues): DecodedValue {
    return { ...this.decoder.decode(value, args), type: this.type };
  }
}
