import type Java from "frida-java-bridge";
import { Decoder } from "../../../shared/decoders/baseDecoder";
import type { DecodedValue } from "../../../shared/decoders/decodedValue";
import type { DecoderArgValues } from "../../../shared/decoders/decoderArgs";
import { DECODER_ARG_ROLES } from "../../../shared/decoders/decoderArgs";
import { base64ReadLimit, bytesToString, decodeBase64Value, readBytesLimited } from "../../../shared/bytes";
import { decodePrimitiveArray } from "./ArrayDecoder";
import { arraySliceBounds, javaToString } from "./StringDecoder";

// Throws on invalid base64 so OverrideDecoder falls back to the default type decoder.
export class Base64Decoder extends Decoder<Java.Wrapper> {
  readonly decoderName = "Base64Decoder";
  override readonly sliceRoles = this.type === "[B" || this.type === "[C" ? DECODER_ARG_ROLES : [];
  override readonly description =
    "Base64-decodes a `String`, a `byte[]` or `char[]`, or the `toString()` of a value, as text if the bytes are printable text, otherwise as hex, up to `maxLength` bytes.";

  decode(value: Java.Wrapper, args?: DecoderArgValues): DecodedValue {
    let decodedValue: string | null = null;
    const bounds = value != null && (this.type === "[B" || this.type === "[C") ? arraySliceBounds(value, args, this.type, this.name) : undefined;
    if (value != null && bounds !== null) {
      const [encoded, inputTruncated] = this.readEncoded(value, bounds, base64ReadLimit(this.settings.maxLength));
      decodedValue = decodeBase64Value(encoded, this.settings.maxLength, inputTruncated);
    }
    return {
      type: this.type,
      name: this.name,
      value: decodedValue,
    };
  }

  private readEncoded(value: Java.Wrapper, bounds: { start: number; end: number } | undefined, limit: number): [string, boolean] {
    if (this.type === "[B") {
      const { start, end } = bounds!;
      const [bytes, truncated] = readBytesLimited(value as unknown as ArrayLike<number>, limit, start, end);
      return [bytesToString(bytes), truncated];
    }
    if (this.type === "[C") {
      const { start, end } = bounds!;
      const decodeLen = Math.min(end - start, limit);
      return [decodePrimitiveArray(value, "[C", decodeLen, start).join(""), end - start > decodeLen];
    }
    const text = javaToString(value);
    return [text.slice(0, limit), text.length > limit];
  }
}
