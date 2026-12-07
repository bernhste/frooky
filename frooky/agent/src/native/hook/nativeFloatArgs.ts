import { Param } from "../../shared/decoders/decodable";
import { parseNativeFridaType } from "../decoders/nativeFridaType";

// The FP register of a float/double param or return value, counted among float/double values only.
interface FloatArgSlot {
  fpIndex: number;
  byteLength: 4 | 8;
}

// Where a param's value lives: `args[argIndex]`, counted among int/pointer params, or an FP register,
// counted among float/double params. E.g. `f(int a, double b, int c)`: a -> int 0, b -> float 0, c -> int 1.
type NativeArgSlot = { kind: "float"; fpIndex: number; byteLength: 4 | 8 } | { kind: "int"; argIndex: number };

// FP argument registers on SysV x86-64, Windows x64 and AAPCS64; further float args are on the stack (not supported)
const MAX_FP_ARG_REGISTERS = 8;

// NativeArgSlot of every declared param
export function planArgSlots(params: readonly Pick<Param, "type">[] | undefined): NativeArgSlot[] {
  if (!params) return [];

  let fpIndex = 0;
  let argIndex = 0;
  return params.map((param) => {
    const fridaType = parseNativeFridaType(param.type);
    if (fridaType === "float" || fridaType === "double") {
      return { kind: "float", fpIndex: fpIndex++, byteLength: fridaType === "float" ? 4 : 8 };
    }
    return { kind: "int", argIndex: argIndex++ };
  });
}

// A float/double return value is always in the first FP register (XMM0 / D0).
export function planFloatRetTypeSlot(returns: { type: string } | undefined): FloatArgSlot | undefined {
  if (!returns) return undefined;

  const fridaType = parseNativeFridaType(returns.type);
  if (fridaType === "float" || fridaType === "double") {
    return { fpIndex: 0, byteLength: fridaType === "float" ? 4 : 8 };
  }
  return undefined;
}

// True on x86-64 (`rax`) and arm64 (`x0`), where float/double args are passed in separate FP registers.
// False on 32-bit x86 (cdecl passes them on the stack) and 32-bit ARM (softfp passes them in general-purpose
// registers with alignment padding). There, params are read from args[] by position, which is wrong for
// signatures that mix int and float/double params.
export function usesSeparateFloatRegisterFile(context?: CpuContext): boolean {
  if (context !== undefined) {
    const registers = context as unknown as Record<string, unknown>;
    return "rax" in registers || "x0" in registers;
  }
  return Process.arch === "arm64" || Process.arch === "x64";
}

const XMM_REGISTERS = ["xmm0", "xmm1", "xmm2", "xmm3", "xmm4", "xmm5", "xmm6", "xmm7"];
const S_REGISTERS = ["s0", "s1", "s2", "s3", "s4", "s5", "s6", "s7"];
const D_REGISTERS = ["d0", "d1", "d2", "d3", "d4", "d5", "d6", "d7"];

let floatScratch: NativePointer | undefined;

function bitsFromArrayBuffer(buffer: ArrayBuffer, byteLength: 4 | 8): NativePointer {
  // XMM registers are little-endian, a float/double lives in the low bytes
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

// The raw bits of an FP register as a NativePointer, for NativeValueDecoder. Only valid if
// usesSeparateFloatRegisterFile(). Returns null for a float arg passed on the stack (9th and later).
export function readFloatArgBits(context: CpuContext, slot: FloatArgSlot): NativePointer | null {
  if (slot.fpIndex >= MAX_FP_ARG_REGISTERS) return null;

  const registers = context as unknown as Record<string, ArrayBuffer | number | undefined>;

  const xmm = registers[XMM_REGISTERS[slot.fpIndex]];
  if (xmm instanceof ArrayBuffer) {
    // x86-64
    return bitsFromArrayBuffer(xmm, slot.byteLength);
  }

  // arm64: Frida returns d<n>/s<n> as numbers, so they are converted back to bits
  const armRegister = registers[slot.byteLength === 4 ? S_REGISTERS[slot.fpIndex] : D_REGISTERS[slot.fpIndex]];
  if (typeof armRegister === "number") {
    return bitsFromNumber(armRegister, slot.byteLength);
  }

  return null;
}

// The value of every param for its decoder, by position, for a hook with float/double params. With separate FP
// registers, args[] only holds the general-purpose registers, so float/double values are read from the FP registers.
export function collectArgs(args: InvocationArguments | NativePointer[], context: CpuContext, argSlots: NativeArgSlot[]): NativePointer[] {
  const separateFloatLanes = usesSeparateFloatRegisterFile();
  const collected: NativePointer[] = new Array(argSlots.length);
  for (let i = 0; i < argSlots.length; i++) {
    const slot = argSlots[i];
    if (!separateFloatLanes) collected[i] = args[i];
    else if (slot.kind === "float") collected[i] = readFloatArgBits(context, slot) ?? ptr(0);
    else collected[i] = args[slot.argIndex];
  }
  return collected;
}
