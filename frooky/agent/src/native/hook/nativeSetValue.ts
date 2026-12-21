import { bitsFromNumber, NativeArgSlot } from "../../gum/nativeFloatArgs";
import { Param, RetType } from "../../shared/decoders/decodable";
import { SetValue } from "../../shared/frookySettings";
import { integerBits, isSetBytes, setBytes, setInteger, setNotSupported, setNumber } from "../../shared/hook/setValue";
import { cTypeOf, isJniPointerType, FUNDAMENTAL_TYPE_SIZES, FridaFundamentalType, parseNativeFridaType } from "../decoders/nativeFridaType";

const SIGNED_TYPES = new Set<FridaFundamentalType>(["char", "int8", "int16", "int", "int32", "int64", "long", "ssize_t"]);

// What text can be written to: `char`, bytes and `void`.
const TEXT_TYPES = new Set<FridaFundamentalType>(["char", "uchar", "int8", "uint8", "void"]);

function isFloatType(fridaType: unknown): fridaType is "float" | "double" {
  return fridaType === "float" || fridaType === "double";
}

// Gives the bits of a `set` for one call.
export type BitsSource = () => NativePointer;

// What a `set` writes: the bits a caller would pass, a float value, or the bytes for the memory a pointer points at.
export type NativeSetValue = { bits: BitsSource } | { float: number; byteLength: 4 | 8 } | { bytes: Uint8Array };

// Gives a reference to a new `java.lang.String` or `byte[]`.
export type JavaReferenceBuilder = (value: string | Uint8Array) => NativePointer;

// Throws SetNotSupported for a type `set` can't write.
export function nativeSetValue(decodable: Param | RetType, set: SetValue, buildJavaReference?: JavaReferenceBuilder): NativeSetValue {
  const cType = cTypeOf(decodable);
  const fridaType = parseNativeFridaType(cType);
  if (set === null && (cType.trim().endsWith("*") || typeof fridaType === "object")) return { bits: () => NULL };
  if (isJniPointerType(cType)) {
    const jniType = cType.trim().toLowerCase();
    if (jniType !== "jstring" && jniType !== "jbytearray") throw setNotSupported(cType, set, "frooky can only set it to '~' (NULL)");
    const value = jniType === "jstring" ? set : isSetBytes(set) ? setBytes(set) : undefined;
    if (!buildJavaReference || (typeof value !== "string" && !(value instanceof Uint8Array))) {
      throw setNotSupported(cType, set, jniType === "jstring" ? "needs text or '~' (NULL)" : "needs { hex: ... }, { base64: ... } or '~' (NULL)");
    }
    return { bits: () => buildJavaReference(value) };
  }
  if (fridaType === undefined) throw setNotSupported(cType, set, "frooky doesn't know this C type");
  if (typeof fridaType !== "string") {
    return { bytes: pointedBytes(cType, fridaType, set) };
  }
  if (isFloatType(fridaType)) {
    return { float: setNumber(cType, set), byteLength: fridaType === "float" ? 4 : 8 };
  }
  if (set === null) throw setNotSupported(cType, set, "only a pointer can be NULL");
  if (fridaType === "void") throw setNotSupported(cType, set, "the function has no return value");
  if (fridaType === "bool") {
    if (typeof set !== "boolean") throw setNotSupported(cType, set, "needs true or false");
  }
  const bits = typeof set === "boolean" ? ptr(set ? 1 : 0) : integerBits(integerOf(cType, fridaType, set));
  return { bits: () => bits };
}

function integerOf(cType: string, fridaType: FridaFundamentalType, set: SetValue): bigint {
  return setInteger(cType, set, FUNDAMENTAL_TYPE_SIZES[fridaType] * 8, SIGNED_TYPES.has(fridaType));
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
  if (typeof set === "string") {
    if (fridaType.depth !== 1 || !TEXT_TYPES.has(fridaType.pointee)) {
      throw setNotSupported(cType, set, "only a pointer to characters or bytes takes text, use { hex: ... } for the bytes behind it");
    }
    return utf8WithTerminator(set);
  }
  if (Array.isArray(set)) return bytesOfNumbers(cType, fridaType, set);
  throw setNotSupported(cType, set, "a pointer takes text, bytes, a list of numbers or '~' (NULL)");
}

// Kept for the lifetime of the script, as the app may use the pointer after the call and after the hook is removed.
const ownBuffers: NativePointer[] = [];

// All calls get the same memory, which the app may have changed, so each call writes the bytes again. A 0 byte at the end
// stops a reader that looks for a terminator, e.g. a C string or a decoder without a `slice`.
export function bytesSource(bytes: Uint8Array): BitsSource {
  const contents = new Uint8Array(bytes.length + 1);
  contents.set(bytes);
  const buffer = Memory.alloc(contents.length);
  ownBuffers.push(buffer);
  return () => buffer.writeByteArray(contents.buffer);
}

function bytesOfNumbers(cType: string, fridaType: { pointee: FridaFundamentalType; depth: number } | undefined, values: SetValue[]): Uint8Array {
  const pointee = fridaType && fridaType.depth === 1 ? fridaType.pointee : undefined;
  const elementSize = pointee ? FUNDAMENTAL_TYPE_SIZES[pointee] : 1;
  if (pointee === undefined || isFloatType(pointee)) {
    throw setNotSupported(cType, values, "frooky can only set a list of whole numbers on a pointer to an integer type");
  }
  const bytes = new Uint8Array(values.length * elementSize);
  const view = new DataView(bytes.buffer);
  values.forEach((value, index) => {
    // A `char` is signed or not, depending on the platform, so its bytes can be written either way.
    const type = pointee === "char" && Number(value) > 127 ? "uchar" : pointee;
    const bits = BigInt.asUintN(elementSize * 8, integerOf(`an element of ${cType}`, type, value));
    const offset = index * elementSize;
    if (elementSize === 1) view.setUint8(offset, Number(bits));
    else if (elementSize === 2) view.setUint16(offset, Number(bits), true);
    else if (elementSize === 4) view.setUint32(offset, Number(bits), true);
    else view.setBigUint64(offset, bits, true);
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
