import { readFloatArgBits } from "../../native/hook/nativeFloatArgs";
import { SwiftMethodSignature } from "./swiftMethodDeclaration";

// Where the Swift calling convention on arm64 puts the arguments and the return value of a method, by their types, as
// measured by the Swift ABI probe (docs/swift-abi.md). It covers the types below; a method with an argument of another
// type is skipped, as that argument would shift where the ones after it are.

// A value for the Swift decoders: `handle` points to the value's bytes, or is the reference of a class instance
export type SwiftValue = { readonly handle: NativePointer };

// An x register by its number, or a floating-point one (d<n>, or s<n> for 4 bytes)
export type SwiftRegister = { x: number } | { fp: number; byteLength: 4 | 8 };

// A value in registers, its bytes in their order, or the reference of a class instance in an x register
export type SwiftValueLocation = { kind: "registers"; registers: SwiftRegister[] } | { kind: "reference"; register: number };

// How a type is passed: in one x register, one floating-point register, two x registers, or as a reference
type SwiftTypeClass = "integer" | "float" | "double" | "string" | "reference";

// x0-x7 and v0-v7 hold arguments; the ones after them are on the stack, which frooky doesn't read yet
const ARGUMENT_REGISTERS = 8;

// integers and Bool, in one x register; a narrower one is in its low bytes, the others undefined
const INTEGER_TYPES = new Set([
  "Swift.Int",
  "Swift.Int64",
  "Swift.Int32",
  "Swift.Int16",
  "Swift.Int8",
  "Swift.UInt",
  "Swift.UInt64",
  "Swift.UInt32",
  "Swift.UInt16",
  "Swift.UInt8",
  "Swift.Bool",
]);

// pointers, in one x register
const POINTER_TYPES = new Set(["Swift.OpaquePointer", "Swift.UnsafeRawPointer", "Swift.UnsafeMutableRawPointer"]);
const TYPED_POINTER = /^Swift\.Unsafe(?:Mutable)?Pointer<.+>$/;

function isPointer(typeName: string): boolean {
  return POINTER_TYPES.has(typeName) || TYPED_POINTER.test(typeName);
}

// in a floating-point register, by their size
const FLOAT_TYPES = new Set(["Swift.Float"]);
const DOUBLE_TYPES = new Set(["Swift.Double", "CoreGraphics.CGFloat"]);

// two x registers: a Character is a String
const STRING_TYPES = new Set(["Swift.String", "Swift.Character"]);

const OPTIONAL = /^Swift\.Optional<(.+)>$/;

// Tells whether a type, e.g. `MyApp.Session` or `__C.NSData`, is a class: its instances are passed as references
export type IsClass = (typeName: string) => boolean;

function classify(typeName: string, isClass: IsClass): SwiftTypeClass | undefined {
  if (INTEGER_TYPES.has(typeName) || isPointer(typeName)) return "integer";
  if (FLOAT_TYPES.has(typeName)) return "float";
  if (DOUBLE_TYPES.has(typeName)) return "double";
  if (STRING_TYPES.has(typeName)) return "string";
  if (isClass(typeName)) return "reference";
  // an Optional of a reference or a pointer is the reference or the pointer, 0 for nil
  const wrapped = OPTIONAL.exec(typeName)?.[1];
  if (wrapped !== undefined) {
    if (isPointer(wrapped)) return "integer";
    if (!OPTIONAL.test(wrapped) && classify(wrapped, isClass) === "reference") return "reference";
  }
  return undefined;
}

export type SwiftArgsPlan = { args: SwiftValueLocation[] } | { skipReason: string };

// Where each argument of a method is on entry, counted separately in the x and the floating-point registers, e.g.
// `f(Swift.Int, Swift.Double, Swift.String)`: x0, d0, x1 and x2. `self` doesn't move them: of a class method it is in
// x20, of a struct or enum after the arguments.
export function planSwiftArgs(signature: SwiftMethodSignature, isClass: IsClass): SwiftArgsPlan {
  if (signature.isAsync) return { skipReason: "frooky doesn't know the calling convention of an async method yet" };
  const args: SwiftValueLocation[] = [];
  let x = 0;
  let fp = 0;
  for (const type of signature.argTypeNames) {
    const typeClass = classify(type, isClass);
    if (!typeClass) return { skipReason: `frooky doesn't know where a '${type}' argument is passed yet` };
    if (typeClass === "float" || typeClass === "double") {
      args.push({ kind: "registers", registers: [{ fp: fp++, byteLength: typeClass === "float" ? 4 : 8 }] });
    } else if (typeClass === "string") {
      args.push({ kind: "registers", registers: [{ x: x++ }, { x: x++ }] });
    } else if (typeClass === "reference") {
      args.push({ kind: "reference", register: x++ });
    } else {
      args.push({ kind: "registers", registers: [{ x: x++ }] });
    }
    if (x > ARGUMENT_REGISTERS || fp > ARGUMENT_REGISTERS) {
      return { skipReason: "it passes arguments on the stack, which frooky doesn't read yet" };
    }
  }
  return { args };
}

// Where the return value of a type is on leave, in the registers it would be passed in as the first argument, or
// undefined for a type frooky doesn't locate yet
export function locateSwiftReturnValue(typeName: string, isClass: IsClass): SwiftValueLocation | undefined {
  const plan = planSwiftArgs({ methodName: "", argLabels: [""], argTypeNames: [typeName], retTypeName: "()" }, isClass);
  return "args" in plan ? plan.args[0] : undefined;
}

// The value at a location: the reference itself, or the registers' bytes copied into memory, a floating-point register's
// 4 or 8 low bytes
export function readSwiftValue(context: CpuContext, location: SwiftValueLocation): SwiftValue {
  const registers = context as unknown as Record<string, NativePointer>;
  if (location.kind === "reference") return { handle: registers[`x${location.register}`] };
  const buffer = Memory.alloc(Process.pointerSize * location.registers.length);
  location.registers.forEach((register, i) => {
    const word = buffer.add(Process.pointerSize * i);
    if ("x" in register) {
      word.writePointer(registers[`x${register.x}`]);
      return;
    }
    const bits = readFloatArgBits(context, { fpIndex: register.fp, byteLength: register.byteLength }) ?? ptr(0);
    if (register.byteLength === 4) word.writeU32(bits.toUInt32());
    else word.writePointer(bits);
  });
  return { handle: buffer };
}
