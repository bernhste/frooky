import type Java from "frida-java-bridge";
import type { DecodedValue } from "../../../../shared/decoders/decodedValue";
import { RecursiveDecoder } from "../../../../shared/decoders/recursiveDecoder";
import type { DecoderSettings } from "../../../../shared/frookySettings";
import { decodeGetterValues } from "../../utils/decodeGetterValues";

// App-bundled class, so look up getters on the runtime class via its own class loader (no fixed className).
export class AndroidXCryptoObjectDecoder extends RecursiveDecoder<Java.Wrapper> {
  readonly decoderName = "AndroidXCryptoObjectDecoder";
  override readonly description = "Decodes an `androidx.biometric.BiometricPrompt.CryptoObject`: the Cipher, Signature or Mac it wraps.";

  protected decodeRecursive(value: Java.Wrapper, childSettings: DecoderSettings): DecodedValue {
    return {
      type: this.type,
      name: this.name,
      value: decodeGetterValues(value, childSettings),
    };
  }
}
