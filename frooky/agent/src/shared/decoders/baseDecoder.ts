import type { Decodable } from "./decodable";
import type { DecodedValue } from "./decodedValue";
import type { DecoderArgRole, DecoderArgValues } from "./decoderArgs";
import type { DecoderSettings } from "../frookySettings";

export abstract class Decoder<TValue> {
  // Explicit name for log messages because class names are minified in release builds.
  public abstract readonly decoderName: string;
  public readonly description?: string;
  // What `slice` can select, none on a value without parts.
  public readonly sliceRoles: readonly DecoderArgRole[] = [];
  // Text that ends at a terminator without a length, which C APIs also ask for with a negative length.
  public readonly isTerminatedText: boolean = false;

  protected decodable: Decodable;
  protected settings: DecoderSettings;
  protected type: string;
  protected name?: string;

  constructor(decodable: Decodable) {
    this.decodable = decodable;
    this.settings = decodable.settings;
    this.type = decodable.type;
    this.name = decodable.name;
  }

  public get declaredType(): string {
    return this.type;
  }

  public abstract decode(value: TValue, args?: DecoderArgValues): DecodedValue;
}
