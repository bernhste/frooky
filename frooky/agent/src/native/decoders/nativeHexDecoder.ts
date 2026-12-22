import { Decoder } from "../../shared/decoders/baseDecoder";
import type { DecodedValue } from "../../shared/decoders/decodedValue";
import type { DecoderArgValues } from "../../shared/decoders/decoderArgs";
import { countArg, DECODER_ARG_ROLES, logDecodeFailure } from "../../shared/decoders/decoderArgs";
import { toHex } from "../../shared/bytes";
import { nativeIntType, readUnsignedBits } from "./nativeConstantsDecoder";
import { parseNativeFridaType } from "./nativeFridaType";
import { readBoundedString, readCString } from "./nativeStringDecoder";

const isNativePointerType = (type: string): boolean => /\*|\[\s*\]/.test(type);

// Float/double arguments arrive as raw IEEE 754 bits from their FP register.
const bitsTypeOf = (type: string): string => {
  const fridaType = parseNativeFridaType(type);
  return fridaType === "float" ? "uint32_t" : fridaType === "double" ? "uint64_t" : type;
};

export class NativeHexDecoder extends Decoder<NativePointer> {
  readonly decoderName = "NativeHexDecoder";
  override readonly description = "Decodes the bytes a pointer points to, up to `maxLength` bytes, or a number as hex of its bits.";
  private readonly bitsType = nativeIntType(bitsTypeOf(this.type));
  private readonly isPointer = isNativePointerType(this.type);
  override readonly sliceRoles = this.isPointer ? DECODER_ARG_ROLES : [];

  public decode(value: NativePointer, args?: DecoderArgValues): DecodedValue {
    return {
      type: this.type,
      name: this.name,
      value: this.isPointer ? this.readBytes(value, args) : this.readNumber(value),
    };
  }

  private readNumber(value: NativePointer): string {
    return "0x" + readUnsignedBits(value, this.bitsType).toString(16);
  }

  private readBytes(input: NativePointer, args: DecoderArgValues | undefined): string | null {
    if (input.isNull()) return null;
    try {
      const maxLength = this.settings.maxLength;
      const start = input.add(countArg(args, "offset") ?? 0);
      const length = countArg(args, "length");
      const [bytes, truncated] = length !== undefined ? readBoundedString(start, length, maxLength) : readCString(start, maxLength);
      return toHex(bytes) + (truncated ? "..." : "");
    } catch (e) {
      logDecodeFailure(`Unable to decode ${this.type} as hex`, e);
      return null;
    }
  }
}
