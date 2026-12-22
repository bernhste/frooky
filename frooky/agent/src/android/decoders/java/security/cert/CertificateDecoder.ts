import type Java from "frida-java-bridge";
import { Decoder } from "../../../../../shared/decoders/baseDecoder";
import type { DecodedValue } from "../../../../../shared/decoders/decodedValue";
import { inLocalFrame, JavaMethod } from "../../../../jni";
import { bytesAsSha256, keyAlgorithm, stringOrNull } from "../../../utils/javaReferences";
import { decodeFields } from "../../../utils/javaValues";

const CERTIFICATE = "java.security.cert.Certificate";
const getType = new JavaMethod(CERTIFICATE, "getType", "()Ljava/lang/String;");
const getPublicKey = new JavaMethod(CERTIFICATE, "getPublicKey", "()Ljava/security/PublicKey;");
const getEncoded = new JavaMethod(CERTIFICATE, "getEncoded", "()[B");

export class CertificateDecoder extends Decoder<Java.Wrapper> {
  readonly decoderName = "CertificateDecoder";
  override readonly description =
    "Decodes a `java.security.cert.Certificate` that is not X.509: its type, public key algorithm and SHA-256 fingerprint.";

  decode(value: Java.Wrapper): DecodedValue {
    if (value == null) return { type: this.type, name: this.name, value: null };
    const certificate: NativePointer = value.$h;
    return {
      type: this.type,
      name: this.name,
      value: inLocalFrame(() =>
        decodeFields(this.type, {
          type: () => stringOrNull(getType.call(certificate)),
          publicKeyAlgorithm: () => keyAlgorithm(getPublicKey.call(certificate)),
          sha256: () => bytesAsSha256(getEncoded.call(certificate)),
        }),
      ),
    };
  }
}
