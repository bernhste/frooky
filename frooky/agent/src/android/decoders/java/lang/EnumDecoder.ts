import type Java from "frida-java-bridge";
import { Decoder } from "../../../../shared/decoders/baseDecoder";
import type { DecodedValue } from "../../../../shared/decoders/decodedValue";
import { inLocalFrame, JavaMethod, readJavaString } from "../../../jni";

const nameOf = new JavaMethod("java.lang.Enum", "name", "()Ljava/lang/String;");

export class EnumDecoder extends Decoder<Java.Wrapper> {
  readonly decoderName = "EnumDecoder";
  override readonly description = "Decodes an enum constant as its declared name (`name()`), even if the enum overrides `toString()`.";

  decode(value: Java.Wrapper): DecodedValue {
    return {
      type: this.type,
      name: this.name,
      value: value == null ? null : inLocalFrame(() => readJavaString(nameOf.call(value.$h), Infinity)),
    };
  }
}
