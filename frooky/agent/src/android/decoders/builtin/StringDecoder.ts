import type Java from "frida-java-bridge";
import { Decoder } from "../../../shared/decoders/baseDecoder";
import type { DecodedValue } from "../../../shared/decoders/decodedValue";
import { decodePrimitiveArray } from "./ArrayDecoder";
import type { DecoderArgValues } from "../../../shared/decoders/decoderArgs";
import { DECODER_ARG_ROLES, logDecodeFailure, sliceBounds } from "../../../shared/decoders/decoderArgs";
import { bytesToString, readBytesLimited, trimIncompleteUtf8Tail } from "../../../shared/bytes";
import { truncateString } from "../../../shared/utils";
import { JAVA_STRING, javaText, readJavaString } from "../../jni";
import { borrowAs, objectHandle } from "../utils/javaValues";
import { describeTypedValue } from "../../../shared/logTypeName";

// Interface wrappers lack a Java toString() dispatcher and fall back to Object.prototype.toString; cast to Object.
export function javaToString(value: Java.Wrapper): string {
  const target = value.toString === Object.prototype.toString ? borrowAs(value, "java.lang.Object") : value;
  return target.toString();
}

export class StringDecoder extends Decoder<Java.Wrapper> {
  readonly decoderName = "StringDecoder";
  override readonly sliceRoles = this.type === "[B" || this.type === "[C" ? DECODER_ARG_ROLES : [];
  override readonly description =
    "Decodes a value with its Java `toString()`, a `byte[]` as text (UTF-8 if valid, otherwise ASCII) and a `char[]` as text, up to `maxLength` characters or bytes.";

  decode(value: Java.Wrapper, args?: DecoderArgValues): DecodedValue {
    var decodedValue: any;
    const bounds = value != null && (this.type === "[B" || this.type === "[C") ? arraySliceBounds(value, args, this.type, this.name) : undefined;
    if (value == null) {
      decodedValue = value;
    } else if (bounds === null) {
      decodedValue = null;
    } else if (this.type === "[B") {
      const { start, end } = bounds!;
      const [bytes, truncated] = readBytesLimited(value as unknown as ArrayLike<number>, this.settings.maxLength, start, end);
      decodedValue = truncated ? bytesToString(trimIncompleteUtf8Tail(bytes)) + "..." : bytesToString(bytes);
    } else if (this.type === "[C") {
      const chars = value as unknown as ArrayLike<string>;
      const { start, end } = bounds!;
      const decodeLen = Math.min(end - start, this.settings.maxLength);
      decodedValue = decodePrimitiveArray(chars, "[C", decodeLen, start).join("") + (end - start > decodeLen ? "..." : "");
    } else {
      decodedValue = truncateString(this.textOf(value), this.settings.maxLength);
    }
    return {
      type: this.type,
      name: this.name,
      value: decodedValue,
    };
  }

  private textOf(value: Java.Wrapper): string {
    const object = objectHandle(value);
    if (!object) return javaToString(value);
    return this.type === JAVA_STRING ? readJavaString(object, this.settings.maxLength) : javaText(object, this.settings.maxLength);
  }
}

export function arraySliceBounds(
  value: Java.Wrapper,
  args: DecoderArgValues | undefined,
  type: string,
  name?: string,
): { start: number; end: number } | null {
  try {
    return sliceBounds(args, (value as unknown as ArrayLike<unknown>).length);
  } catch (e) {
    logDecodeFailure(`Unable to decode ${describeTypedValue(type, name)}`, e);
    return null;
  }
}
