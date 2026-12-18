import Java from "frida-java-bridge";
import { Decoder } from "../../../shared/decoders/baseDecoder";
import { DecodedValue } from "../../../shared/decoders/decodedValue";
import { DecoderArgValues } from "../../../shared/decoders/decoderArgs";
import { formatBytes, readBytesLimited } from "../../../shared/utils";
import { arraySliceBounds } from "./StringDecoder";

export class ByteArrayDecoder extends Decoder<Java.Wrapper> {
  readonly decoderName = "ByteArrayDecoder";
  readonly description =
    "Decodes a `byte[]` according to `byteFormat` (`auto`, `hex` or `string`), up to `maxLength` bytes, with optional `offset` and `length`.";

  decode(value: Java.Wrapper, args?: DecoderArgValues): DecodedValue {
    if (value == null) return { type: this.type, name: this.name, value: null };
    const bounds = arraySliceBounds(value, args, `${this.type}${this.name ? ` '${this.name}'` : ""}`);
    if (bounds === null) return { type: this.type, name: this.name, value: null };
    const [bytes, truncated] = readBytesLimited(value as unknown as ArrayLike<number>, this.settings.maxLength, bounds.start, bounds.end);
    return { type: this.type, name: this.name, value: formatBytes(bytes, this.settings.byteFormat, truncated) };
  }
}
