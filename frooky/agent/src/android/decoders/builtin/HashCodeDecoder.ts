import Java from "frida-java-bridge";
import { Decoder } from "../../../shared/decoders/baseDecoder";
import { DecodedValue } from "../../../shared/decoders/decodedValue";
import { javaIdentityHashCode } from "../utils/javaValues";

export class HashCodeDecoder extends Decoder<Java.Wrapper> {
  readonly decoderName = "HashCodeDecoder";
  readonly description = "Decodes an object as `<class>@<identity hash code in hex>`, the `hashCode` of the events about it.";

  decode(value: Java.Wrapper): DecodedValue {
    let decodedValue: string | null = null;
    if (value != null) {
      // Primitives and JS strings have no Java identity; throwing lets OverrideDecoder fall back.
      if (typeof value !== "object") throw new Error(`${typeof value} has no identity hash code`);
      // Primitive array wrappers have no $className; fall back to the declared type (e.g. "[I").
      decodedValue = `${value.$className ?? this.type}@${javaIdentityHashCode(value)}`;
    }
    return {
      type: this.type,
      name: this.name,
      value: decodedValue,
    };
  }
}
