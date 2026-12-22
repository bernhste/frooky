import type Java from "frida-java-bridge";
import { Decoder } from "../../../shared/decoders/baseDecoder";
import type { DecodedValue } from "../../../shared/decoders/decodedValue";
import type { DecoderArgValues } from "../../../shared/decoders/decoderArgs";
import { DECODER_ARG_ROLES } from "../../../shared/decoders/decoderArgs";
import { readBytesLimited, toHex } from "../../../shared/bytes";
import { javaBits, javaFloatBits } from "../utils/javaBits";
import { decodePrimitiveArray } from "./ArrayDecoder";
import { arraySliceBounds } from "./StringDecoder";
import { logTypeName } from "../../../shared/logTypeName";

const NUMBER_TYPES = new Set(["byte", "short", "char", "int", "long", "float", "double"]);
const NUMBER_ARRAY_ELEMENTS: Record<string, string> = { "[S": "short", "[C": "char", "[I": "int", "[J": "long", "[F": "float", "[D": "double" };

const numberBits = (value: unknown, type: string): UInt64 | undefined =>
  type === "float" || type === "double" ? javaFloatBits(value, type) : javaBits(value, type);

export class HexDecoder extends Decoder<Java.Wrapper> {
  readonly decoderName = "HexDecoder";
  override readonly sliceRoles = this.type === "[B" || this.type in NUMBER_ARRAY_ELEMENTS ? DECODER_ARG_ROLES : [];
  override readonly description =
    "Decodes a `byte[]` as a hex string, up to `maxLength` bytes, a number as hex of its bits, and an array of other numbers as a list of them in hex.";

  decode(value: Java.Wrapper, args?: DecoderArgValues): DecodedValue {
    return { type: this.type, name: this.name, value: value == null ? null : this.toHex(value, args) };
  }

  private toHex(value: Java.Wrapper, args: DecoderArgValues | undefined): string | unknown[] | null {
    if (NUMBER_TYPES.has(this.type)) {
      const bits = numberBits(value, this.type);
      if (bits === undefined) throw new Error(`${value} is no ${logTypeName(this.type)}`);
      return "0x" + bits.toString(16);
    }
    const elementType = NUMBER_ARRAY_ELEMENTS[this.type];
    if (this.type !== "[B" && !elementType) throw new Error(`${logTypeName(this.type)} is no number or array of numbers`);

    const bounds = arraySliceBounds(value, args, this.type, this.name);
    if (bounds === null) return null;
    const { start, end } = bounds;
    const { maxItems, maxLength } = this.settings;
    if (this.type === "[B") {
      const [bytes, truncated] = readBytesLimited(value as unknown as ArrayLike<number>, maxLength, start, end);
      return toHex(bytes) + (truncated ? "..." : "");
    }
    const decodeLen = Math.min(end - start, maxItems);
    const elements: unknown[] = decodePrimitiveArray(value, elementType, decodeLen, start).map(
      (element) => "0x" + numberBits(element, elementType)!.toString(16),
    );
    if (end - start > decodeLen) elements.push(`[truncated at ${maxItems}]`);
    return elements;
  }
}
