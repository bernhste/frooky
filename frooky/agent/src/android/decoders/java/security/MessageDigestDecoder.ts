import type Java from "frida-java-bridge";
import { Decoder } from "../../../../shared/decoders/baseDecoder";
import type { DecodedValue } from "../../../../shared/decoders/decodedValue";
import { inLocalFrame, JavaField, JavaMethod } from "../../../jni";
import { chosenProviderName } from "../../utils/cryptoEngines";
import { stringOrNull } from "../../utils/javaReferences";
import { decodeFields } from "../../utils/javaValues";

const DIGEST = "java.security.MessageDigest";
const providerField = new JavaField(DIGEST, "provider");
const getAlgorithm = new JavaMethod(DIGEST, "getAlgorithm", "()Ljava/lang/String;");
const getDigestLength = new JavaMethod<number>(DIGEST, "getDigestLength", "()I", "int32");

export class MessageDigestDecoder extends Decoder<Java.Wrapper> {
  readonly decoderName = "MessageDigestDecoder";
  override readonly description = "Decodes a `java.security.MessageDigest`: algorithm, provider and digest length in bytes.";

  decode(value: Java.Wrapper): DecodedValue {
    if (value == null) return { type: this.type, name: this.name, value: null };
    const digest: NativePointer = value.$h;
    return {
      type: this.type,
      name: this.name,
      value: inLocalFrame(() =>
        decodeFields(this.type, {
          algorithm: () => stringOrNull(getAlgorithm.call(digest)),
          provider: () => chosenProviderName(digest, providerField),
          digestLength: () => getDigestLength.call(digest),
        }),
      ),
    };
  }
}
