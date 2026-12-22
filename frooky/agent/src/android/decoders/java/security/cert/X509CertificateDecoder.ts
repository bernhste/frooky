import type Java from "frida-java-bridge";
import { Decoder } from "../../../../../shared/decoders/baseDecoder";
import type { DecodedValue } from "../../../../../shared/decoders/decodedValue";
import type { DecoderSettings } from "../../../../../shared/frookySettings";
import { inLocalFrame, javaText, JavaMethod, visitElements } from "../../../../jni";
import { bytesAsSha256, dateAsIso, keyAlgorithm, stringOrNull } from "../../../utils/javaReferences";
import { decodeFields } from "../../../utils/javaValues";

const CERTIFICATE = "java.security.cert.X509Certificate";
const getSubject = new JavaMethod(CERTIFICATE, "getSubjectX500Principal", "()Ljavax/security/auth/x500/X500Principal;");
const getIssuer = new JavaMethod(CERTIFICATE, "getIssuerX500Principal", "()Ljavax/security/auth/x500/X500Principal;");
const getPrincipalName = new JavaMethod("javax.security.auth.x500.X500Principal", "getName", "()Ljava/lang/String;");
const getSerialNumber = new JavaMethod(CERTIFICATE, "getSerialNumber", "()Ljava/math/BigInteger;");
const bigIntegerText = new JavaMethod("java.math.BigInteger", "toString", "(I)Ljava/lang/String;", "pointer", ["int32"]);
const getNotBefore = new JavaMethod(CERTIFICATE, "getNotBefore", "()Ljava/util/Date;");
const getNotAfter = new JavaMethod(CERTIFICATE, "getNotAfter", "()Ljava/util/Date;");
const getSignatureAlgorithm = new JavaMethod(CERTIFICATE, "getSigAlgName", "()Ljava/lang/String;");
const getPublicKey = new JavaMethod(CERTIFICATE, "getPublicKey", "()Ljava/security/PublicKey;");
const getAlternativeNames = new JavaMethod(CERTIFICATE, "getSubjectAlternativeNames", "()Ljava/util/Collection;");
const getListItem = new JavaMethod("java.util.List", "get", "(I)Ljava/lang/Object;", "pointer", ["int32"]);
const getEncoded = new JavaMethod(CERTIFICATE, "getEncoded", "()[B");

export function decodeX509Certificate(certificate: NativePointer, settings: DecoderSettings): Record<string, unknown> {
  return inLocalFrame(() =>
    decodeFields("X509Certificate", {
      subject: () => stringOrNull(getPrincipalName.call(getSubject.call(certificate))),
      issuer: () => stringOrNull(getPrincipalName.call(getIssuer.call(certificate))),
      serialNumber: () => "0x" + stringOrNull(bigIntegerText.call(getSerialNumber.call(certificate), 16)),
      notBefore: () => dateAsIso(getNotBefore.call(certificate)),
      notAfter: () => dateAsIso(getNotAfter.call(certificate)),
      signatureAlgorithm: () => stringOrNull(getSignatureAlgorithm.call(certificate)),
      publicKeyAlgorithm: () => keyAlgorithm(getPublicKey.call(certificate)),
      subjectAlternativeNames: () => decodeSubjectAlternativeNames(certificate, settings.maxItems),
      sha256: () => bytesAsSha256(getEncoded.call(certificate)),
    }),
  );
}

// Each SAN entry is a [type, value] List; extract only the value at index 1.
function decodeSubjectAlternativeNames(certificate: NativePointer, maxItems: number): string[] | null {
  const names = getAlternativeNames.call(certificate);
  if (names.isNull()) return null;
  const result: string[] = [];
  const hasMore = visitElements(names, maxItems, (entry) => result.push(javaText(getListItem.call(entry, 1), Infinity)));
  if (hasMore) result.push(`[truncated at ${maxItems}]`);
  return result;
}

export class X509CertificateDecoder extends Decoder<Java.Wrapper> {
  readonly decoderName = "X509CertificateDecoder";
  override readonly description =
    "Decodes a `java.security.cert.X509Certificate`: subject, issuer, serial number, validity, algorithms, subject alternative names and SHA-256 fingerprint.";

  decode(value: Java.Wrapper): DecodedValue {
    return {
      type: this.type,
      name: this.name,
      value: value == null ? null : decodeX509Certificate(value.$h, this.settings),
    };
  }
}
