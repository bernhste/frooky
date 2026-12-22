import type Java from "frida-java-bridge";
import { Decoder } from "../../../../shared/decoders/baseDecoder";
import type { DecodedValue } from "../../../../shared/decoders/decodedValue";
import { inLocalFrame, JavaField, JavaMethod } from "../../../jni";
import { chosenProviderName } from "../../utils/cryptoEngines";
import { stringOrNull } from "../../utils/javaReferences";
import { decodeFields } from "../../utils/javaValues";

const MAC = "javax.crypto.Mac";
const initializedField = new JavaField<number>(MAC, "initialized", "uint8");
const spiField = new JavaField(MAC, "spi");
const providerField = new JavaField(MAC, "provider");
const getAlgorithm = new JavaMethod(MAC, "getAlgorithm", "()Ljava/lang/String;");
const getMacLength = new JavaMethod<number>(MAC, "getMacLength", "()I", "int32");

// See cryptoEngines.ts for why only a Mac with a chosen provider shows its provider and length.
export class MacDecoder extends Decoder<Java.Wrapper> {
  readonly decoderName = "MacDecoder";
  override readonly description =
    "Decodes a `javax.crypto.Mac`: algorithm, and once initialized its provider and MAC length, without choosing a provider.";

  decode(value: Java.Wrapper): DecodedValue {
    if (value == null) return { type: this.type, name: this.name, value: null };
    const mac: NativePointer = value.$h;
    return {
      type: this.type,
      name: this.name,
      value: inLocalFrame(() =>
        decodeFields(this.type, {
          algorithm: () => stringOrNull(getAlgorithm.call(mac)),
          initialized: () => initializedField.read(mac) !== 0,
          provider: () => chosenProviderName(mac, providerField),
          macLength: () => (spiField.read(mac).isNull() ? null : getMacLength.call(mac)),
        }),
      ),
    };
  }
}
