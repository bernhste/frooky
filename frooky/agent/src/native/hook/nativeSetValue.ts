import { bitsFromNumber, NativeArgSlot } from "../../gum/nativeFloatArgs";
import { Param, RetType } from "../../shared/decoders/decodable";
import { SetValue } from "../../shared/frookySettings";
import { isSetBytes, isSetMap, setBytes, setNotSupported } from "../../shared/hook/setValue";
import { cTypeOf, FUNDAMENTAL_TYPE_SIZES, FridaFundamentalType, parseNativeFridaType } from "../decoders/nativeFridaType";

const SIGNED_RANGES: Partial<Record<FridaFundamentalType, [number, number]>> = {
  char: [-128, 127],
  int8: [-128, 127],
  int16: [-32768, 32767],
  int: [-2147483648, 2147483647],
  int32: [-2147483648, 2147483647],
};

const UNSIGNED_MAX: Partial<Record<FridaFundamentalType, number>> = {
  bool: 1,
  uchar: 255,
  uint8: 255,
  uint16: 65535,
  uint: 4294967295,
  uint32: 4294967295,
};

function isFloatType(fridaType: unknown): fridaType is "float" | "double" {
  return fridaType === "float" || fridaType === "double";
}

// What a `set` writes: the bits a caller would pass, a float value, or the bytes for the memory a pointer points at.
export type NativeSetValue = { bits: NativePointer } | { float: number; byteLength: 4 | 8 } | { bytes: Uint8Array };

// Throws SetNotSupported for a type `set` can't write.
export function nativeSetValue(decodable: Param | RetType, set: SetValue): NativeSetValue {
  const cType = cTypeOf(decodable);
  const fridaType = parseNativeFridaType(cType);
  if (fridaType === undefined) throw setNotSupported(cType, set, "frooky doesn't know this C type");
  if (typeof fridaType !== "string") {
    if (set === null) return { bits: ptr(0) };
    return { bytes: pointedBytes(cType, fridaType, set) };
  }
  if (isFloatType(fridaType)) {
    if (typeof set !== "number") throw setNotSupported(cType, set, "needs a number");
    return { float: set, byteLength: fridaType === "float" ? 4 : 8 };
  }
  if (set === null) throw setNotSupported(cType, set, "only a pointer can be NULL");
  if (fridaType === "void") throw setNotSupported(cType, set, "the function has no return value");
  if (fridaType === "bool") {
    if (typeof set !== "boolean") throw setNotSupported(cType, set, "needs true or false");
    return { bits: ptr(set ? 1 : 0) };
  }
  if (typeof set === "boolean") return { bits: ptr(set ? 1 : 0) };
  if (typeof set !== "number") throw setNotSupported(cType, set, "needs a number");
  if (!Number.isInteger(set)) throw setNotSupported(cType, set, "needs a whole number");
  const signed = SIGNED_RANGES[fridaType];
  if (signed && (set < signed[0] || set > signed[1])) throw setNotSupported(cType, set, `is out of the range ${signed[0]} to ${signed[1]}`);
  const unsignedMax = UNSIGNED_MAX[fridaType];
  if (unsignedMax !== undefined && (set < 0 || set > unsignedMax)) throw setNotSupported(cType, set, `is out of the range 0 to ${unsignedMax}`);
  return { bits: set < 0 ? new NativePointer(int64(set)) : new NativePointer(uint64(set)) };
}

// Frida's QuickJS has no TextEncoder.
export function utf8WithTerminator(text: string): Uint8Array {
  const pointer = Memory.allocUtf8String(text);
  let length = 0;
  while (pointer.add(length).readU8() !== 0) length++;
  return new Uint8Array(pointer.readByteArray(length + 1)!);
}

// The bytes a `set` puts where a pointer points.
function pointedBytes(cType: string, fridaType: { pointee: FridaFundamentalType; depth: number }, set: SetValue): Uint8Array {
  if (isSetBytes(set)) return setBytes(set);
  // C strings end with a 0 byte.
  if (typeof set === "string") return utf8WithTerminator(set);
  if (Array.isArray(set)) return bytesOfNumbers(cType, fridaType, set);
  if (isSetMap(set)) throw setNotSupported(cType, set, "a pointer takes text, bytes, a list of numbers or '~' (NULL)");
  throw setNotSupported(cType, set, "a pointer takes text, bytes, a list of numbers or '~' (NULL)");
}

// Memory of frooky's own, which lives as long as the returned pointer is referenced. A 0 byte at its end stops a
// reader that looks for a terminator, e.g. a C string or a decoder without a `slice`.
export function allocateBytes(bytes: Uint8Array): NativePointer {
  const buffer = Memory.alloc(bytes.length + 1);
  buffer.writeByteArray([...Array.from(bytes), 0]);
  return buffer;
}

function bytesOfNumbers(cType: string, fridaType: { pointee: FridaFundamentalType; depth: number } | undefined, values: SetValue[]): Uint8Array {
  const pointee = fridaType && fridaType.depth === 1 ? fridaType.pointee : undefined;
  const elementSize = pointee ? FUNDAMENTAL_TYPE_SIZES[pointee] : 1;
  if (pointee === undefined || isFloatType(pointee)) {
    throw setNotSupported(cType, values, "frooky can only set a list of whole numbers on a pointer to an integer type");
  }
  const bytes = new Uint8Array(values.length * elementSize);
  const view = new DataView(bytes.buffer);
  const signed = pointee.startsWith("int") || pointee === "char" || pointee === "long" || pointee === "ssize_t";
  values.forEach((value, index) => {
    if (typeof value !== "number" || !Number.isInteger(value)) throw setNotSupported(cType, value, "needs a whole number");
    const offset = index * elementSize;
    if (elementSize === 1) signed ? view.setInt8(offset, value) : view.setUint8(offset, value);
    else if (elementSize === 2) signed ? view.setInt16(offset, value, true) : view.setUint16(offset, value, true);
    else if (elementSize === 4) signed ? view.setInt32(offset, value, true) : view.setUint32(offset, value, true);
    else view.setBigInt64(offset, BigInt(value), true);
  });
  return bytes;
}

// Writes the bits of a `set` into the register or stack slot the caller used.
export function writeArgSlot(args: InvocationArguments, context: CpuContext, slot: NativeArgSlot, bits: NativePointer): void {
  if (slot.kind === "int") {
    args[slot.argIndex] = bits;
    return;
  }
  if (slot.kind === "stack") {
    if (slot.byteLength >= 8) {
      args[slot.argIndex] = bits;
      return;
    }
    // Several arguments share one 8-byte word on Apple's arm64, so keep the bits of the others.
    const mask = uint64(2)
      .shl(slot.byteLength * 8 - 1)
      .sub(1);
    const kept = args[slot.argIndex].and(mask.shl(slot.bitOffset).not());
    args[slot.argIndex] = kept.or(bits.and(mask).shl(slot.bitOffset));
    return;
  }
  writeFloatRegister(context, slot.fpIndex, slot.byteLength, bits);
}

const XMM_REGISTERS = ["xmm0", "xmm1", "xmm2", "xmm3", "xmm4", "xmm5", "xmm6", "xmm7"];
const S_REGISTERS = ["s0", "s1", "s2", "s3", "s4", "s5", "s6", "s7"];
const D_REGISTERS = ["d0", "d1", "d2", "d3", "d4", "d5", "d6", "d7"];

// Frida exposes d<n>/s<n> on arm64 as numbers and xmm<n> on x86-64 as an ArrayBuffer.
export function writeFloatRegister(context: CpuContext, fpIndex: number, byteLength: 4 | 8, bits: NativePointer): void {
  const registers = context as unknown as Record<string, unknown>;
  const armName = byteLength === 4 ? S_REGISTERS[fpIndex] : D_REGISTERS[fpIndex];
  if (armName in registers) {
    const scratch = Memory.alloc(8);
    scratch.writePointer(bits);
    registers[armName] = byteLength === 4 ? scratch.readFloat() : scratch.readDouble();
    return;
  }
  const buffer = new ArrayBuffer(16);
  const view = new DataView(buffer);
  if (byteLength === 4) view.setUint32(0, bits.toUInt32(), true);
  else view.setBigUint64(0, BigInt(bits.toString()) & 0xffffffffffffffffn, true);
  registers[XMM_REGISTERS[fpIndex]] = buffer;
}

export function floatBits(value: number, byteLength: 4 | 8): NativePointer {
  return bitsFromNumber(value, byteLength);
}
