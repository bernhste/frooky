import type Java from "frida-java-bridge";
import type { DecodedValue } from "../../../../../shared/decoders/decodedValue";
import { RecursiveDecoder } from "../../../../../shared/decoders/recursiveDecoder";
import type { DecoderSettings } from "../../../../../shared/frookySettings";
import { decodeGetterValues } from "../../../utils/decodeGetterValues";

export class SpecDecoder extends RecursiveDecoder<Java.Wrapper> {
  readonly decoderName = "SpecDecoder";
  override readonly description =
    "Decodes an `AlgorithmParameterSpec` or `KeySpec` (IvParameterSpec, GCMParameterSpec, PBEKeySpec, ...) through its getters, with `byte[]` as hex and `char[]` as text.";

  protected decodeRecursive(value: Java.Wrapper, childSettings: DecoderSettings): DecodedValue {
    return {
      type: this.type,
      name: this.name,
      value: decodeGetterValues(value, childSettings, { prefixes: ["get", "is"], inherited: true, compactArrays: true }),
    };
  }
}
