import type Java from "frida-java-bridge";
import { Decoder } from "../../../shared/decoders/baseDecoder";
import type { DecodedValue } from "../../../shared/decoders/decodedValue";
import { javaIdentityHashCode } from "../utils/javaValues";

export class HashCodeDecoder extends Decoder<Java.Wrapper> {
  readonly decoderName = "HashCodeDecoder";
  override readonly description = "Decodes an object as its class, with its identity hash code as `hashCode`, the `hashCode` of the events about it.";

  decode(value: Java.Wrapper): DecodedValue {
    if (value == null) return { type: this.type, name: this.name, value: null };
    // Primitives and JS strings have no Java identity; throwing lets OverrideDecoder fall back.
    if (typeof value !== "object") throw new Error(`${typeof value} has no identity hash code`);
    // Primitive array wrappers have no $className; fall back to the declared type (e.g. "[I").
    return { type: this.type, name: this.name, value: value.$className ?? this.type, hashCode: javaIdentityHashCode(value) };
  }
}
