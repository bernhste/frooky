import type Java from "frida-java-bridge";
import { Decoder } from "../../../shared/decoders/baseDecoder";
import type { ConstantSet } from "../../../shared/decoders/constantNames";
import { decodeBitmask } from "../../../shared/decoders/constantNames";
import type { DecodedValue } from "../../../shared/decoders/decodedValue";
import { logger } from "../../../shared/logger";
import { logTypeName } from "../../../shared/logTypeName";
import { configClassConstants } from "../utils/decodeConstants";
import { javaBits } from "../utils/javaBits";
import { assertPrimitiveValue } from "./ConstantsDecoder";

export class BitmaskDecoder extends Decoder<Java.Wrapper> {
  readonly decoderName = "BitmaskDecoder";
  override readonly description =
    "Decodes an integer bitmask to the names of the constants whose bits are set: of the ones given, or else of the `static final` constants of the given `class` or of the hooked class.";

  private warned = false;
  private readonly constantSet = this.resolveConstantSet();

  decode(value: Java.Wrapper): DecodedValue {
    assertPrimitiveValue(value, this.type);
    const constantSet = this.constantSet;
    const bits = value == null ? undefined : javaBits(value, this.type);
    if (!constantSet || bits === undefined) {
      if (!constantSet && !this.warned) {
        logger.warn(
          `decoder: bitmask on '${this.name ?? logTypeName(this.type)}' needs its constants, e.g. 'decoder: { bitmask: { class: android.content.Intent } }', it is decoded as a number.`,
        );
        this.warned = true;
      }
      return { type: this.type, name: this.name, value };
    }
    return { type: this.type, name: this.name, value: decodeBitmask(bits, constantSet) };
  }

  private resolveConstantSet(): ConstantSet | undefined {
    const options = this.settings.decoderOptions;
    if (options?.constants) return { constants: options.constants };
    if (!options?.class && !this.decodable.declaringClass) return undefined;
    const entries = configClassConstants(this.decodable).flatMap(({ name, value }) => {
      const bits = javaBits(value, this.type);
      return name !== undefined && bits !== undefined ? [[name, bits.toNumber()] as const] : [];
    });
    this.warned = entries.length === 0;
    return entries.length ? { constants: Object.fromEntries(entries) } : undefined;
  }
}
