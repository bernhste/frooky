import Java from "frida-java-bridge";
import { Decoder } from "../../../shared/decoders/baseDecoder";
import { DecodedValue } from "../../../shared/decoders/decodedValue";
import { configClassConstants } from "../utils/decodeConstants";

// Decodes a value to the name of the matching constant, e.g. `1` -> `ENCRYPT_MODE` for `Cipher.init(int, Key)`.
// The constants are the map in `decoderOptions.constants`, or else the `static final` fields of `decoderOptions.class` or of the
// hooked class that match `decoderOptions.fields`. Falls back to the raw value if no constant matches. Throws for a value
// that is no primitive, e.g. an `int[]` or a `List`, so OverrideDecoder decodes it with the default decoder of its type.
export class ConstantsDecoder extends Decoder<Java.Wrapper> {
  readonly decoderName = "ConstantsDecoder";
  readonly description =
    "Decodes a value to the name of the matching constant in `decoderOptions.constants`, or else of the `static final` constants of `decoderOptions.class` or of the hooked class, e.g. `1` to `ENCRYPT_MODE` for `Cipher.init()`.";

  // the name per value, the first constant declared if several have it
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

  // the `static final` fields of the type of the value, by their normalized value. NaN equals no value.
  private nameByClassValue(): Map<unknown, string> {
    const names = new Map<unknown, string>();
    for (const { type, name, value } of configClassConstants(this.decodable)) {
      if (type === this.type && name !== undefined && !Number.isNaN(value) && !names.has(value)) names.set(value, name);
    }
    return names;
  }

  // An `int` is compared as 32 bits, so `0x80000000` and `-2147483648` are the same constant.
  private nameByConfigValue(constants: Record<string, number>): Map<number, string> {
    const names = new Map<number, string>();
    for (const [name, c] of Object.entries(constants)) {
      const key = this.type === "int" ? c >>> 0 : c;
      if (!Number.isNaN(key) && !names.has(key)) names.set(key, name);
    }
    return names;
  }

  // Compares numbers, so only numeric values match.
  private findInConfig(value: Java.Wrapper, names: Map<number, string>): string | undefined {
    const n = Number(String(value));
    if (Number.isNaN(n)) return undefined;
    return names.get(this.type === "int" ? n >>> 0 : n);
  }

  // Frida passes `int`s as signed numbers, decodeConstantValues() returns them unsigned (`>>> 0`), and `long`s as
  // decimal strings, as a `long` beyond 2^53 has no exact JS number
  private normalize(value: Java.Wrapper): unknown {
    if (this.type === "int") return Number(value) >>> 0;
    if (this.type === "long") return String(value);
    return value;
  }
}

// Constants are primitives, which Frida passes as numbers, booleans, strings and Int64 (`long`). An object or array
// can't be returned as it is either: an event only holds decoded values, and sending the wrapper of a Java object
// fails or, for an array, aborts the app.
export function assertPrimitiveValue(value: unknown, type: string): void {
  if (typeof value === "object" && value !== null && !(value instanceof Int64) && !(value instanceof UInt64)) {
    throw new Error(`${type} is no primitive value`);
  }
}
