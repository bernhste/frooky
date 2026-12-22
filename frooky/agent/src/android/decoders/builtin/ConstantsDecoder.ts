import type Java from "frida-java-bridge";
import { Decoder } from "../../../shared/decoders/baseDecoder";
import type { DecodedValue } from "../../../shared/decoders/decodedValue";
import { configClassConstants } from "../utils/decodeConstants";
import { logTypeName } from "../../../shared/logTypeName";

export class ConstantsDecoder extends Decoder<Java.Wrapper> {
  readonly decoderName = "ConstantsDecoder";
  override readonly description =
    "Decodes a value to the name of the matching constant: of the ones given, or else of the `static final` constants of the given `class` or of the hooked class, e.g. `1` to `ENCRYPT_MODE` for `Cipher.init()`.";

  private readonly configNames = this.settings.decoderOptions?.constants && this.nameByConfigValue(this.settings.decoderOptions.constants);
  private readonly classNames = this.configNames ? undefined : this.nameByClassValue();

  decode(value: Java.Wrapper): DecodedValue {
    assertPrimitiveValue(value, this.type);
    const name = this.configNames ? this.findInConfig(value, this.configNames) : this.classNames!.get(this.normalize(value));
    return {
      type: this.type,
      name: this.name,
      value: name ?? value,
    };
  }

  private nameByClassValue(): Map<unknown, string> {
    const names = new Map<unknown, string>();
    for (const { type, name, value } of configClassConstants(this.decodable)) {
      if (type === this.type && name !== undefined && !Number.isNaN(value) && !names.has(value)) names.set(value, name);
    }
    return names;
  }

  // Compare ints as unsigned 32-bit values so 0x80000000 and -2147483648 match.
  private nameByConfigValue(constants: Record<string, number>): Map<number, string> {
    const names = new Map<number, string>();
    for (const [name, c] of Object.entries(constants)) {
      const key = this.type === "int" ? c >>> 0 : c;
      if (!Number.isNaN(key) && !names.has(key)) names.set(key, name);
    }
    return names;
  }

  private findInConfig(value: Java.Wrapper, names: Map<number, string>): string | undefined {
    const n = Number(String(value));
    if (Number.isNaN(n)) return undefined;
    return names.get(this.type === "int" ? n >>> 0 : n);
  }

  // Frida passes ints signed, while decodeConstantValues() returns them unsigned (>>> 0) and longs as strings.
  private normalize(value: Java.Wrapper): unknown {
    if (this.type === "int") return Number(value) >>> 0;
    if (this.type === "long") return String(value);
    return value;
  }
}

// Reject Java object/array wrappers: events only hold decoded values, and sending a raw wrapper fails or aborts.
export function assertPrimitiveValue(value: unknown, type: string): void {
  if (typeof value === "object" && value !== null && !(value instanceof Int64) && !(value instanceof UInt64)) {
    throw new Error(`${logTypeName(type)} is no primitive value`);
  }
}
