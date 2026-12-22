import type Java from "frida-java-bridge";
import { Decoder } from "../../../../shared/decoders/baseDecoder";
import type { DecodedValue } from "../../../../shared/decoders/decodedValue";
import { inLocalFrame, JavaMethod } from "../../../jni";
import { bytesAsHex, keyAlgorithm, stringOrNull } from "../../utils/javaReferences";
import { decodeFields } from "../../utils/javaValues";

const getFormat = new JavaMethod("java.security.Key", "getFormat", "()Ljava/lang/String;");
const getEncoded = new JavaMethod("java.security.Key", "getEncoded", "()[B");

export class KeyDecoder extends Decoder<Java.Wrapper> {
  readonly decoderName = "KeyDecoder";
  override readonly description =
    "Decodes any `java.security.Key` (SecretKey, PublicKey, PrivateKey): its algorithm, encoding format and encoded key material as hex, up to `maxLength` bytes.";

  decode(value: Java.Wrapper): DecodedValue {
    if (value == null) return { type: this.type, name: this.name, value: null };
    const key: NativePointer = value.$h;
    return {
      type: this.type,
      name: this.name,
      value: inLocalFrame(() =>
        decodeFields(this.type, {
          algorithm: () => keyAlgorithm(key),
          format: () => stringOrNull(getFormat.call(key)),
          encoded: () => bytesAsHex(getEncoded.call(key), this.settings.maxLength),
        }),
      ),
    };
  }
}
