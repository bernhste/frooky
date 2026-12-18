import type Java from "frida-java-bridge";
import { Decoder } from "../../../shared/decoders/baseDecoder";
import { Decodable } from "../../../shared/decoders/decodable";
import { DecodedValue } from "../../../shared/decoders/decodedValue";
import { DecoderArgValues } from "../../../shared/decoders/decoderArgs";
import { logger } from "../../../shared/logger";
import { describeTypedValue } from "../../../shared/logTypeName";

export class OverrideDecoder extends Decoder<Java.Wrapper> {
  readonly decoderName: string;
  readonly description: string | undefined;

  private readonly override: Decoder<Java.Wrapper>;
  private readonly fallback: Decoder<Java.Wrapper>;
  private warned = false;

  constructor(decodable: Decodable, override: Decoder<Java.Wrapper>, fallback: Decoder<Java.Wrapper>) {
    super(decodable);
    this.override = override;
    this.fallback = fallback;
    this.decoderName = override.decoderName;
    this.description = override.description;
  }

  decode(value: Java.Wrapper, args?: DecoderArgValues): DecodedValue {
    try {
      return this.override.decode(value, args);
    } catch (e) {
      const message = `Decoder '${this.settings.decoder}' failed on ${describeTypedValue(this.type, this.name)}, using ${this.fallback.decoderName}: ${e}`;
      if (this.warned) {
        logger.debug(message);
      } else {
        logger.warn(message);
        this.warned = true;
      }
      return this.fallback.decode(value, args);
    }
  }
}
