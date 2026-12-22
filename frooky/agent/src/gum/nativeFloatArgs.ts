import type { Param } from "../shared/decoders/decodable";
import { cTypeOf, FUNDAMENTAL_TYPE_SIZES, parseNativeFridaType } from "../native/decoders/nativeFridaType";

interface FloatArgSlot {
  fpIndex: number;
  byteLength: 4 | 8;
}

// Where the caller puts an argument: in a register of its kind, or on the stack once these are used up. Frida's args[]
// has the integer registers and then the stack in words of 8 bytes.
export type NativeArgSlot =
  ({ kind: "float" } & FloatArgSlot) | { kind: "int"; argIndex: number } | { kind: "stack"; argIndex: number; bitOffset: number; byteLength: number };

export type CallingConvention = { intRegisters: number; packsStack: boolean };

const MAX_FP_ARG_REGISTERS = 8;

// SysV x86-64 passes 6 integers in registers and AAPCS64 8. On the stack, every argument takes 8 bytes, except on Apple's
// arm64, where it takes its own size: https://developer.apple.com/documentation/xcode/writing-arm64-code-for-apple-platforms
export function callingConvention(platform: string = Process.platform, arch: string = Process.arch): CallingConvention {
  return { intRegisters: arch === "x64" ? 6 : 8, packsStack: platform === "darwin" && arch === "arm64" };
}

export function planArgSlots(
  params: readonly Pick<Param, "type" | "cType">[] | undefined,
  { intRegisters, packsStack }: CallingConvention = callingConvention(),
): NativeArgSlot[] {
  let fpIndex = 0;
  let argIndex = 0;
  let stackBytes = 0;
  return (params ?? []).map((param) => {
    const fridaType = parseNativeFridaType(cTypeOf(param));
    const isFloat = fridaType === "float" || fridaType === "double";
    if (isFloat && fpIndex < MAX_FP_ARG_REGISTERS) {
      return { kind: "float", fpIndex: fpIndex++, byteLength: fridaType === "float" ? 4 : 8 };
    }
    if (!isFloat && argIndex < intRegisters) return { kind: "int", argIndex: argIndex++ };

    const byteLength = packsStack && typeof fridaType === "string" ? FUNDAMENTAL_TYPE_SIZES[fridaType] : 8;
    const offset = Math.ceil(stackBytes / byteLength) * byteLength;
    stackBytes = offset + byteLength;
    return { kind: "stack", argIndex: intRegisters + Math.floor(offset / 8), bitOffset: (offset % 8) * 8, byteLength };
  });
}

// How many of Frida's args[] the slots read.
export function fridaArgCount(argSlots: readonly NativeArgSlot[]): number {
  return Math.max(0, ...argSlots.map((slot) => (slot.kind === "float" ? 0 : slot.argIndex + 1)));
}

// Whether args[i] is the parameter i.
export function areFridaArgs(argSlots: readonly NativeArgSlot[]): boolean {
  return argSlots.every((slot, i) => slot.kind !== "float" && slot.argIndex === i && (slot.kind === "int" || slot.byteLength === 8));
}

export function planFloatRetTypeSlot(returns: { type: string; cType?: string } | undefined): FloatArgSlot | undefined {
  if (!returns) return undefined;

  const fridaType = parseNativeFridaType(cTypeOf(returns));
  if (fridaType === "float" || fridaType === "double") {
    return { fpIndex: 0, byteLength: fridaType === "float" ? 4 : 8 };
  }
  return undefined;
}

// 32-bit x86 (cdecl) and 32-bit ARM (softfp) do not use a separate FP argument register file.
export function usesSeparateFloatRegisterFile(context?: CpuContext): boolean {
  if (context !== undefined) {
    const registers = context as unknown as Record<string, unknown>;
    return "rax" in registers || "x0" in registers;
  }
  return Process.arch === "arm64" || Process.arch === "x64";
}

const XMM_REGISTERS = ["xmm0", "xmm1", "xmm2", "xmm3", "xmm4", "xmm5", "xmm6", "xmm7"];
export const S_REGISTERS = ["s0", "s1", "s2", "s3", "s4", "s5", "s6", "s7"];
export const D_REGISTERS = ["d0", "d1", "d2", "d3", "d4", "d5", "d6", "d7"];

let floatScratch: NativePointer | undefined;

function bitsFromArrayBuffer(buffer: ArrayBuffer, byteLength: 4 | 8): NativePointer {
  // XMM registers are little-endian with the scalar in the low bytes.
  const view = new DataView(buffer);
  if (byteLength === 4) return ptr(view.getUint32(0, true));
  const lo = view.getUint32(0, true);
  const hi = view.getUint32(4, true);
  return new NativePointer(uint64(hi).shl(32).or(lo));
}

export function bitsFromNumber(value: number, byteLength: 4 | 8): NativePointer {
  floatScratch ??= Memory.alloc(8);
  if (byteLength === 4) {
    floatScratch.writeFloat(value);
    return ptr(floatScratch.readU32());
  }
  floatScratch.writeDouble(value);
  return new NativePointer(floatScratch.readU64());
}

export function readFloatArgBits(context: CpuContext, slot: FloatArgSlot): NativePointer | null {
  const registers = context as unknown as Record<string, ArrayBuffer | number | undefined>;

  const xmm = registers[XMM_REGISTERS[slot.fpIndex]];
  if (xmm instanceof ArrayBuffer) {
    return bitsFromArrayBuffer(xmm, slot.byteLength);
  }

  // On arm64, Frida exposes d<n>/s<n> as JS numbers; convert back to raw bits.
  const armRegister = registers[slot.byteLength === 4 ? S_REGISTERS[slot.fpIndex] : D_REGISTERS[slot.fpIndex]];
  if (typeof armRegister === "number") {
    return bitsFromNumber(armRegister, slot.byteLength);
  }

  return null;
}

export function collectArgs(args: InvocationArguments | NativePointer[], context: CpuContext, argSlots: NativeArgSlot[]): NativePointer[] {
  const separateFloatLanes = usesSeparateFloatRegisterFile();
  const collected: NativePointer[] = new Array(argSlots.length);
  for (let i = 0; i < argSlots.length; i++) {
    const slot = argSlots[i];
    if (!separateFloatLanes) collected[i] = args[i];
    else if (slot.kind === "float") collected[i] = readFloatArgBits(context, slot) ?? ptr(0);
    else if (slot.kind === "stack" && slot.byteLength < 8) collected[i] = args[slot.argIndex].shr(slot.bitOffset).and(2 ** (slot.byteLength * 8) - 1);
    else collected[i] = args[slot.argIndex];
  }
  return collected;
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
