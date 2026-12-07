import { readFloatArgBits } from "../../native/hook/nativeFloatArgs";
import { SwiftMethodSignature } from "./swiftMethodDeclaration";
import { lowerParts, MAX_DIRECT_PARTS, SwiftLayout } from "./swiftTypeLayout";

// Where the Swift calling convention on arm64 puts the arguments and the return value of a method, by the layouts of
// their types (swiftTypeLayout.ts), by the rules in docs/swift-abi.md, for any type. A method with an argument
// of a type frooky doesn't know the layout of is skipped, as that argument would shift where the ones after it are.

// A value for the Swift decoders: `handle` points to the value's bytes
export type SwiftValue = { readonly handle: NativePointer };

// An x register by its number, or a floating-point one (d<n>, or s<n> for 4 bytes)
export type SwiftRegister = { x: number } | { fp: number; byteLength: 4 | 8 };

// A register and where its low `byteLength` bytes go in the value
export type SwiftRegisterPart = { register: SwiftRegister; offset: number; byteLength: number };

export type SwiftValueLocation =
  // in registers: the value of `size` bytes is put together from their parts
  | { kind: "registers"; size: number; parts: SwiftRegisterPart[] }
  // by address, in an x register: a value of more than 4 parts, of a type whose layout its callers don't know, or an
  // `inout` argument
  | { kind: "address"; register: number }
  // a return value at the address the caller put in x8
  | { kind: "returnBuffer" };

// x0-x7 and v0-v7 hold arguments; the ones after them are on the stack, which frooky doesn't read yet
const ARGUMENT_REGISTERS = 8;

const INOUT = /^inout /;

// The layout of a type by its demangled name, undefined if frooky doesn't know it
export type LayoutOf = (typeName: string) => SwiftLayout | undefined;

// The parts a value is passed in, or undefined if it is passed by address
function directParts(layout: SwiftLayout): ReturnType<typeof lowerParts> | undefined {
  if (!layout.parts) return undefined;
  const parts = lowerParts(layout.parts);
  return parts.length <= MAX_DIRECT_PARTS ? parts : undefined;
}

// The registers the parts of a value take, from the next free x and floating-point registers
function inRegisters(layout: SwiftLayout, parts: ReturnType<typeof lowerParts>, next: { x: number; fp: number }): SwiftValueLocation {
  return {
    kind: "registers",
    size: layout.size,
    parts: parts.map((part) => ({
      register: part.float ? { fp: next.fp++, byteLength: part.byteLength === 4 ? 4 : 8 } : { x: next.x++ },
      offset: part.offset,
      byteLength: part.byteLength,
    })),
  };
}

export type SwiftArgsPlan = { args: SwiftValueLocation[] } | { skipReason: string };

// Where each argument of a method is on entry. Each part of a value takes the next free register, counted separately in
// the x and the floating-point registers, e.g. `f(Swift.Int, Swift.Double, Swift.String)`: x0, d0, x1 and x2. `self`
// doesn't move them: of a class method it is in x20, of a struct or enum after the arguments.
export function planSwiftArgs(signature: SwiftMethodSignature, layoutOf: LayoutOf): SwiftArgsPlan {
  if (signature.isAsync) return { skipReason: "frooky doesn't know the calling convention of an async method yet" };
  const args: SwiftValueLocation[] = [];
  const next = { x: 0, fp: 0 };
  for (const type of signature.argTypeNames) {
    if (INOUT.test(type)) {
      args.push({ kind: "address", register: next.x++ });
    } else {
      const layout = layoutOf(type);
      if (!layout) return { skipReason: `frooky doesn't know where a '${type}' argument is passed yet` };
      const parts = directParts(layout);
      args.push(parts ? inRegisters(layout, parts, next) : { kind: "address", register: next.x++ });
    }
    // a value that starts in x7 can end on the stack
    if (next.x > ARGUMENT_REGISTERS || next.fp > ARGUMENT_REGISTERS) {
      return { skipReason: "it passes arguments on the stack, which frooky doesn't read yet" };
    }
  }
  return { args };
}

// Where the return value of a type is on leave: in the registers it would be passed in as the first argument, or at the
// address the caller put in x8 for a value passed by address. undefined for a type frooky doesn't know the layout of.
export function locateSwiftReturnValue(typeName: string, layoutOf: LayoutOf): SwiftValueLocation | undefined {
  const layout = layoutOf(typeName);
  if (!layout) return undefined;
  const parts = directParts(layout);
  return parts ? inRegisters(layout, parts, { x: 0, fp: 0 }) : { kind: "returnBuffer" };
}

// The argument's type for its decoder: `inout Swift.Int` is decoded as a `Swift.Int`
export function withoutInout(typeName: string): string {
  return typeName.replace(INOUT, "");
}

export function isInout(typeName: string): boolean {
  return INOUT.test(typeName);
}

const X_REGISTERS = ["x0", "x1", "x2", "x3", "x4", "x5", "x6", "x7"];
let scratchWord: NativePointer | undefined;

// Byte size of the buffer needed for a register-passed Swift value (rounded up to a whole number of words)
export function swiftValueBufferSize(size: number): number {
  return Math.max(Process.pointerSize, Math.ceil(size / Process.pointerSize) * Process.pointerSize);
}

// The value at a location. Registers are copied into memory at their parts' offsets, a floating-point register's 4 or
// 8 low bytes. `returnBuffer` is the address x8 held on entry. When `scratch` is provided for a register value, it is
// written in place instead of allocating a new buffer.
export function readSwiftValue(context: CpuContext, location: SwiftValueLocation, returnBuffer?: NativePointer, scratch?: NativePointer): SwiftValue {
  const registers = context as unknown as Record<string, NativePointer>;
  if (location.kind === "address") return { handle: registers[X_REGISTERS[location.register]] };
  if (location.kind === "returnBuffer") return { handle: returnBuffer ?? NULL };
  const buffer = scratch ?? Memory.alloc(swiftValueBufferSize(location.size));
  const parts = location.parts;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const { register } = part;
    const val =
      "x" in register
        ? registers[X_REGISTERS[register.x]]
        : (readFloatArgBits(context, { fpIndex: register.fp, byteLength: register.byteLength }) ?? ptr(0));
    if (part.byteLength === Process.pointerSize) {
      buffer.add(part.offset).writePointer(val);
    } else {
      scratchWord ??= Memory.alloc(Process.pointerSize);
      scratchWord.writePointer(val);
      Memory.copy(buffer.add(part.offset), scratchWord, part.byteLength);
    }
  }
  return { handle: buffer };
}
