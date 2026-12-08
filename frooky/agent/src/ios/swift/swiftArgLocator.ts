import { readFloatArgBits } from "../../native/hook/nativeFloatArgs";
import { SwiftMethodSignature } from "./swiftMethodDeclaration";
import { lowerParts, MAX_DIRECT_PARTS, SwiftLayout } from "./swiftTypeLayout";

// Swift arm64 calling convention argument/return locator (see docs/swift-abi.md).

export type SwiftValue = { readonly handle: NativePointer };

export type SwiftRegister = { x: number } | { fp: number; byteLength: 4 | 8 };

export type SwiftRegisterPart = { register: SwiftRegister; offset: number; byteLength: number };

export type SwiftValueLocation =
  { kind: "registers"; size: number; parts: SwiftRegisterPart[] } | { kind: "address"; register: number } | { kind: "returnBuffer" };

// x0-x7 and v0-v7 hold register arguments; stack arguments are not yet supported.
const ARGUMENT_REGISTERS = 8;

const INOUT = /^inout /;

export type LayoutOf = (typeName: string) => SwiftLayout | undefined;

function directParts(layout: SwiftLayout): ReturnType<typeof lowerParts> | undefined {
  if (!layout.parts) return undefined;
  const parts = lowerParts(layout.parts);
  return parts.length <= MAX_DIRECT_PARTS ? parts : undefined;
}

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

// x and fp register counters advance independently; self does not shift them (x20 for classes, trailing for value types).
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
    // A multi-register value starting near x7/v7 can spill onto the stack.
    if (next.x > ARGUMENT_REGISTERS || next.fp > ARGUMENT_REGISTERS) {
      return { skipReason: "it passes arguments on the stack, which frooky doesn't read yet" };
    }
  }
  return { args };
}

export function locateSwiftReturnValue(typeName: string, layoutOf: LayoutOf): SwiftValueLocation | undefined {
  const layout = layoutOf(typeName);
  if (!layout) return undefined;
  const parts = directParts(layout);
  return parts ? inRegisters(layout, parts, { x: 0, fp: 0 }) : { kind: "returnBuffer" };
}

export function withoutInout(typeName: string): string {
  return typeName.replace(INOUT, "");
}

export function isInout(typeName: string): boolean {
  return INOUT.test(typeName);
}

const X_REGISTERS = ["x0", "x1", "x2", "x3", "x4", "x5", "x6", "x7"];
let scratchWord: NativePointer | undefined;

export function swiftValueBufferSize(size: number): number {
  return Math.max(Process.pointerSize, Math.ceil(size / Process.pointerSize) * Process.pointerSize);
}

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
