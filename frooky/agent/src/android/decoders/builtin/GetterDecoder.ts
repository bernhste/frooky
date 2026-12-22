import type Java from "frida-java-bridge";
import type { Decodable } from "../../../shared/decoders/decodable";
import type { DecodedValue } from "../../../shared/decoders/decodedValue";
import { childSettings, RecursiveDecoder } from "../../../shared/decoders/recursiveDecoder";
import type { DecoderSettings } from "../../../shared/frookySettings";
import type { GetterOptions } from "../utils/decodeGetterValues";
import { decodeGetterValues } from "../utils/decodeGetterValues";

const DEFAULT_OPTIONS: GetterOptions = { prefixes: ["get", "is"], inherited: true };

export class GetterDecoder extends RecursiveDecoder<Java.Wrapper> {
  readonly decoderName: string = "GetterDecoder";
  override readonly description: string =
    "Decodes an object by calling its public, no-argument `get*()` and `is*()` methods, including inherited ones.";

  private readonly options: GetterOptions;
  // Clear decoder override for child getters to prevent recursive getter expansion (e.g. via Enum.getDeclaringClass()).
  private readonly getterSettings: DecoderSettings = { ...childSettings(this.settings), decoder: undefined, decoderOptions: undefined };

  constructor(decodable: Decodable, options: GetterOptions = DEFAULT_OPTIONS) {
    super(decodable);
    this.options = options;
  }

  protected decodeRecursive(value: Java.Wrapper): DecodedValue {
    return {
      type: this.type,
      name: this.name,
      value: decodeGetterValues(value, this.getterSettings, this.options),
    };
  }
}
