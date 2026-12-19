import { Decoder } from "../../shared/decoders/baseDecoder";
import { Decodable } from "../../shared/decoders/decodable";
import { DecodedValue } from "../../shared/decoders/decodedValue";
import { logger } from "../../shared/logger";
import { ConstantSet, decodeConstant, decodeBitmask } from "../../shared/decoders/constantNames";
import { FridaFundamentalType, parseNativeFridaType } from "./nativeFridaType";
import { decodeSigned64 } from "./nativeValueDecoder";

const BYTE_SIZES: Partial<Record<FridaFundamentalType, () => number>> = {
  bool: () => 1,
  char: () => 1,
  uchar: () => 1,
  int8: () => 1,
  uint8: () => 1,
  int16: () => 2,
  uint16: () => 2,
  int: () => 4,
  uint: () => 4,
  int32: () => 4,
  uint32: () => 4,
  int64: () => 8,
  uint64: () => 8,
  long: () => Process.pointerSize,
  ulong: () => Process.pointerSize,
  size_t: () => Process.pointerSize,
  ssize_t: () => Process.pointerSize,
};

export type NativeIntType = { size: number; unsigned: boolean };

// Unknown integer types (e.g. mode_t) default to signed 32-bit, matching a C enum.
export function nativeIntType(type: string): NativeIntType {
  const fridaType = parseNativeFridaType(type);
  if (typeof fridaType !== "string") return { size: 4, unsigned: false };
  return { size: BYTE_SIZES[fridaType]?.() ?? 4, unsigned: /^(uchar|uint|ulong|size_t|bool)/.test(fridaType) };
}

export function readUnsignedBits(value: NativePointer, intType: NativeIntType): UInt64 {
  if (intType.size === 8) return uint64(value.toString());
  const bits = intType.size * 8;
  return uint64(bits === 32 ? value.toUInt32() : value.toUInt32() & ((1 << bits) - 1));
}

// 64-bit integers are decimal text, as NativeValueDecoder decodes them.
function integerValue(bits: UInt64, { size, unsigned }: NativeIntType): number | string {
  if (size === 8) return unsigned ? bits.toString() : decodeSigned64(bits);
  const n = bits.toNumber();
  const signBit = 2 ** (size * 8 - 1);
  return !unsigned && n >= signBit ? n - 2 * signBit : n;
}

export class NativeConstantsDecoder extends Decoder<NativePointer> {
  readonly decoderName = "NativeConstantsDecoder";
  readonly description = "Decodes an integer to the name of the constant with that value, of the ones given or of a preset.";

  private readonly constants: Record<string, number> | undefined;
  private readonly intType = nativeIntType(this.type);

  // A null preset means a built-in preset has no values on this platform; undefined means the constants of the hook file.
  constructor(decodable: Decodable, preset?: ConstantSet | null) {
    super(decodable);
    this.constants = preset === undefined ? decodable.settings.decoderOptions?.constants : preset?.constants;
    if (!this.constants && preset === undefined) {
      logger.warn(
        `decoder: constant on '${decodable.name ?? decodable.type}' needs its constants, e.g. 'decoder: { constant: { AF_INET: 2 } }', it is decoded as a number.`,
      );
    }
  }

  public decode(value: NativePointer): DecodedValue {
    const integer = integerValue(readUnsignedBits(value, this.intType), this.intType);
    return {
      type: this.type,
      name: this.name,
      value: this.constants ? decodeConstant(integer, this.constants) : integer,
    };
  }
}

export class NativeBitmaskDecoder extends Decoder<NativePointer> {
  readonly decoderName = "NativeBitmaskDecoder";
  readonly description = "Decodes an integer bitmask to the names of the constants whose bits are set, of the ones given or of a preset.";

  private readonly constantSet: ConstantSet | undefined;
  private readonly intType = nativeIntType(this.type);

  constructor(decodable: Decodable, preset?: ConstantSet | null) {
    super(decodable);
    if (preset !== undefined) {
      this.constantSet = preset ?? undefined;
    } else if (decodable.settings.decoderOptions?.constants) {
      this.constantSet = { constants: decodable.settings.decoderOptions.constants };
    }
    if (!this.constantSet && preset === undefined) {
      logger.warn(
        `decoder: bitmask on '${decodable.name ?? decodable.type}' needs its constants, e.g. 'decoder: { bitmask: { O_CREAT: 0x40 } }', it is decoded as a number.`,
      );
    }
  }

  public decode(value: NativePointer): DecodedValue {
    const bits = readUnsignedBits(value, this.intType);
    return {
      type: this.type,
      name: this.name,
      value: this.constantSet ? decodeBitmask(bits, this.constantSet) : integerValue(bits, { ...this.intType, unsigned: true }),
    };
  }
}
