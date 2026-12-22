import type Java from "frida-java-bridge";
import { Decoder } from "../../../../shared/decoders/baseDecoder";
import type { DecodedValue } from "../../../../shared/decoders/decodedValue";
import { inLocalFrame, JavaField, JavaMethod } from "../../../jni";
import { chosenProviderName, ConstantNames } from "../../utils/cryptoEngines";
import { bytesAsHex, stringOrNull } from "../../utils/javaReferences";
import { decodeFields } from "../../utils/javaValues";

const CIPHER = "javax.crypto.Cipher";
const initializedField = new JavaField<number>(CIPHER, "initialized", "uint8");
const spiField = new JavaField(CIPHER, "spi");
const opmodeField = new JavaField<number>(CIPHER, "opmode", "int32");
const providerField = new JavaField(CIPHER, "provider");
const getAlgorithm = new JavaMethod(CIPHER, "getAlgorithm", "()Ljava/lang/String;");
const getIv = new JavaMethod(CIPHER, "getIV", "()[B");
const getBlockSize = new JavaMethod<number>(CIPHER, "getBlockSize", "()I", "int32");
const opmodes = new ConstantNames(CIPHER, ["ENCRYPT_MODE", "DECRYPT_MODE", "WRAP_MODE", "UNWRAP_MODE"]);

// See cryptoEngines.ts for why only initialized ciphers show their provider, IV and block size.
export class CipherDecoder extends Decoder<Java.Wrapper> {
  readonly decoderName = "CipherDecoder";
  override readonly description =
    "Decodes a `javax.crypto.Cipher`: transformation, and once initialized its mode, provider, IV (as hex) and block size, without choosing a provider.";

  decode(value: Java.Wrapper): DecodedValue {
    if (value == null) return { type: this.type, name: this.name, value: null };
    const cipher: NativePointer = value.$h;
    const initialized = initializedField.read(cipher) !== 0;
    return {
      type: this.type,
      name: this.name,
      value: inLocalFrame(() =>
        decodeFields(this.type, {
          algorithm: () => stringOrNull(getAlgorithm.call(cipher)),
          initialized: () => initialized,
          opmode: () => (initialized ? opmodes.nameOf(opmodeField.read(cipher)) : null),
          provider: () => chosenProviderName(cipher, providerField),
          iv: () => (initialized ? bytesAsHex(getIv.call(cipher), this.settings.maxLength) : null),
          blockSize: () => (spiField.read(cipher).isNull() ? null : getBlockSize.call(cipher)),
        }),
      ),
    };
  }
}
