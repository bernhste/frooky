import type Java from "frida-java-bridge";
import { Decoder } from "../../../../../shared/decoders/baseDecoder";
import type { DecodedValue } from "../../../../../shared/decoders/decodedValue";
import { logger } from "../../../../../shared/logger";
import { inLocalFrame, JavaMethod } from "../../../../jni";
import { decodeX509Certificate } from "../../../java/security/cert/X509CertificateDecoder";
import { bytesAsSha256, wrapReference } from "../../../utils/javaReferences";
import { useJavaClass } from "../../../utils/javaValues";

const generateCertificate = new JavaMethod(
  "java.security.cert.CertificateFactory",
  "generateCertificate",
  "(Ljava/io/InputStream;)Ljava/security/cert/Certificate;",
);
const toByteArray = new JavaMethod("android.content.pm.Signature", "toByteArray", "()[B");

// Returns a local reference: one of a wrapper ends with the wrapper.
function parseCertificate(bytes: NativePointer): NativePointer {
  const factory = useJavaClass("java.security.cert.CertificateFactory").getInstance("X.509");
  const stream = useJavaClass("java.io.ByteArrayInputStream").$new(wrapReference(bytes, "[B"));
  try {
    return generateCertificate.call(factory.$h, stream.$h);
  } finally {
    factory.$dispose();
    stream.$dispose();
  }
}

export class PackageSignatureDecoder extends Decoder<Java.Wrapper> {
  readonly decoderName = "PackageSignatureDecoder";
  override readonly description =
    "Decodes an `android.content.pm.Signature` (an app signing certificate) like an X.509 certificate, with its SHA-256 fingerprint.";

  decode(value: Java.Wrapper): DecodedValue {
    if (value == null) return { type: this.type, name: this.name, value: null };
    return { type: this.type, name: this.name, value: inLocalFrame(() => this.decodeBytes(toByteArray.call(value.$h))) };
  }

  private decodeBytes(bytes: NativePointer): Record<string, unknown> {
    try {
      return decodeX509Certificate(parseCertificate(bytes), this.settings);
    } catch (e) {
      logger.debug(`Signature is no X.509 certificate: ${e}`);
      return { sha256: bytesAsSha256(bytes) };
    }
  }
}
