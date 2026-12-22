import type { NativeArgSlot } from "../../gum/nativeFloatArgs";
import { readFloatArgBits } from "../../gum/nativeFloatArgs";
import type { StructLayout, ValueLayout } from "./objcTypeEncoding";
import { argSlotType, objcValueKind, planMethodArgSlots } from "./objcTypes";

// Where Apple's arm64 calling convention puts a struct passed by value:
// https://developer.apple.com/documentation/xcode/writing-arm64-code-for-apple-platforms
export type StructPlace = { kind: "struct"; layout: StructLayout } & (
  | { in: "registers"; argIndex: number }
  | { in: "fpRegisters"; fpIndex: number; floats: Floats }
  | { in: "stack"; byteOffset: number }
  | { in: "memory"; pointer: NativeArgSlot }
);
type Floats = { count: number; byteLength: 4 | 8 };
export type ArgPlace = NativeArgSlot | StructPlace;

const REGISTERS = 8;
const WORD = 8;
const MAX_REGISTER_STRUCT_SIZE = 16;
const MAX_FLOATS = 4;

// A struct of up to 4 floats or 4 doubles, also in nested structs and arrays, takes a floating-point register for each.
function floatsOf(layout: ValueLayout): Floats | undefined {
  const types: string[] = [];
  const collect = (value: ValueLayout): void => {
    if (types.length > MAX_FLOATS) return;
    if (value.kind === "scalar") types.push(value.fridaType);
    else if (value.kind === "struct") value.fields.forEach((field) => collect(field.layout));
    else for (let i = 0; i < value.count && types.length <= MAX_FLOATS; i++) collect(value.element);
  };
  collect(layout);
  const [type] = types;
  if (types.length > MAX_FLOATS || (type !== "float" && type !== "double") || types.some((other) => other !== type)) return undefined;
  return { count: types.length, byteLength: type === "float" ? 4 : 8 };
}

// The places of a method's arguments up to the first one by value whose layout is unknown, after `self` and `_cmd`.
export function planArgPlaces(encodedArgTypes: readonly string[], layouts: readonly (StructLayout | undefined)[] = []): ArgPlace[] {
  if (layouts.every((layout) => layout === undefined)) {
    const unknown = encodedArgTypes.findIndex((type) => objcValueKind(type).kind === "unsupported");
    return planMethodArgSlots(unknown === -1 ? encodedArgTypes : encodedArgTypes.slice(0, unknown));
  }
  const places: ArgPlace[] = [];
  let argIndex = 2;
  let fpIndex = 0;
  let stackBytes = 0;
  const onStack = (byteLength: number, align: number): number => {
    const offset = Math.ceil(stackBytes / align) * align;
    stackBytes = offset + byteLength;
    return offset;
  };
  const scalar = (type: string): NativeArgSlot => {
    const slotType = argSlotType(type);
    const isFloat = slotType !== "void *";
    if (isFloat && fpIndex < REGISTERS) return { kind: "float", fpIndex: fpIndex++, byteLength: slotType === "float" ? 4 : 8 };
    if (!isFloat && argIndex < REGISTERS) return { kind: "int", argIndex: argIndex++ };
    const byteLength = stackSizeOf(type);
    const offset = onStack(byteLength, byteLength);
    return { kind: "stack", argIndex: REGISTERS + Math.floor(offset / WORD), bitOffset: (offset % WORD) * 8, byteLength };
  };
  for (const [i, type] of encodedArgTypes.entries()) {
    const layout = layouts[i];
    if (!layout) {
      if (objcValueKind(type).kind === "unsupported") break;
      places.push(scalar(type));
      continue;
    }
    const floats = floatsOf(layout);
    if (floats) {
      if (fpIndex + floats.count <= REGISTERS) {
        places.push({ kind: "struct", layout, in: "fpRegisters", fpIndex, floats });
        fpIndex += floats.count;
      } else {
        // An argument that doesn't fit leaves the remaining registers of its kind unused.
        fpIndex = REGISTERS;
        places.push({ kind: "struct", layout, in: "stack", byteOffset: onStack(layout.size, floats.byteLength) });
      }
    } else if (layout.size > MAX_REGISTER_STRUCT_SIZE) {
      places.push({ kind: "struct", layout, in: "memory", pointer: scalar("void *") });
    } else {
      const words = Math.ceil(layout.size / WORD);
      if (argIndex + words <= REGISTERS) {
        places.push({ kind: "struct", layout, in: "registers", argIndex });
        argIndex += words;
      } else {
        argIndex = REGISTERS;
        places.push({ kind: "struct", layout, in: "stack", byteOffset: onStack(words * WORD, WORD) });
      }
    }
  }
  return places;
}

// The size an argument has on the stack, as planArgSlots() determines it.
function stackSizeOf(type: string): number {
  const ints = new Array<string>(REGISTERS - 2).fill("void *");
  const floats = new Array<string>(REGISTERS).fill("double");
  const slots = planMethodArgSlots([...ints, ...floats, type]);
  const last = slots[slots.length - 1];
  return last.kind === "int" ? WORD : last.byteLength;
}

// Clang gives a struct on the stack whole words, but Frida's libffi only its own size and alignment, so the original
// method would get this struct and what follows in the wrong place.
export function canPassOnStructs(places: readonly ArgPlace[]): boolean {
  return !places.some((place) => place.kind === "struct" && place.in === "stack" && !floatsOf(place.layout) && place.layout.align < WORD);
}

export function readsRegisters(places: readonly ArgPlace[]): boolean {
  return places.some((place) => (place.kind === "struct" ? place.in === "fpRegisters" : place.kind === "float"));
}

// How many of Frida's args[] the places read.
export function argCountOf(places: readonly ArgPlace[]): number {
  const countOf = (place: ArgPlace): number => {
    if (place.kind === "float") return 0;
    if (place.kind !== "struct") return place.argIndex + 1;
    if (place.in === "fpRegisters") return 0;
    if (place.in === "memory") return countOf(place.pointer);
    const words = Math.ceil(place.layout.size / WORD);
    return place.in === "registers" ? place.argIndex + words : REGISTERS + Math.ceil((place.byteOffset + place.layout.size) / WORD);
  };
  return Math.max(0, ...places.map(countOf));
}

const argWords = (args: InvocationArguments | NativePointer[], argIndex: number, count: number): NativePointer => {
  const memory = Memory.alloc(count * WORD);
  for (let i = 0; i < count; i++) memory.add(i * WORD).writePointer(args[argIndex + i]);
  return memory;
};

function floatRegisters(context: CpuContext, fpIndex: number, { count, byteLength }: Floats): NativePointer {
  const memory = Memory.alloc(count * WORD);
  for (let i = 0; i < count; i++) {
    const bits = readFloatArgBits(context, { fpIndex: fpIndex + i, byteLength }) ?? NULL;
    const address = memory.add(i * byteLength);
    if (byteLength === 4) address.writeU32(bits.toUInt32());
    else address.writePointer(bits);
  }
  return memory;
}

// The address of the struct's bytes. The returned pointer keeps their memory alive.
export function readStructArg(place: StructPlace, args: InvocationArguments | NativePointer[], context: CpuContext): NativePointer {
  if (place.in === "fpRegisters") return floatRegisters(context, place.fpIndex, place.floats);
  if (place.in === "memory") return args[(place.pointer as { argIndex: number }).argIndex];
  if (place.in === "registers") return argWords(args, place.argIndex, Math.ceil(place.layout.size / WORD));
  const firstWord = Math.floor(place.byteOffset / WORD);
  const words = Math.ceil((place.byteOffset + place.layout.size) / WORD) - firstWord;
  // Copied, as the address of a part of the words wouldn't keep their memory alive. `stack` does until then.
  const stack = argWords(args, REGISTERS + firstWord, words);
  const memory = Memory.alloc(place.layout.size);
  Memory.copy(memory, stack.add(place.byteOffset % WORD), place.layout.size);
  return memory;
}

// Whether the caller passes the address for the returned struct in x8, which has to be read when the method is entered.
export function returnsInMemory(layout: StructLayout): boolean {
  return floatsOf(layout) === undefined && layout.size > MAX_REGISTER_STRUCT_SIZE;
}

export function readReturnedStruct(layout: StructLayout, context: CpuContext, x0: NativePointer): NativePointer {
  const floats = floatsOf(layout);
  if (floats) return floatRegisters(context, 0, floats);
  return argWords([x0, (context as Arm64CpuContext).x1], 0, 2);
}

// Writes a struct that Frida gives as the nested array of its fields back into memory.
export function writeStruct(layout: StructLayout, value: unknown[]): NativePointer {
  const memory = Memory.alloc(layout.size);
  const write = (field: ValueLayout, fieldValue: unknown, address: NativePointer): void => {
    if (field.kind === "struct") field.fields.forEach((inner, i) => write(inner.layout, (fieldValue as unknown[])[i], address.add(inner.offset)));
    else if (field.kind === "array") {
      for (let i = 0; i < field.count; i++) write(field.element, (fieldValue as unknown[])[i], address.add(i * field.element.size));
    } else if (field.fridaType === "pointer") address.writePointer(fieldValue as NativePointer);
    else if (field.fridaType === "double") address.writeDouble(fieldValue as number);
    else if (field.fridaType === "float") address.writeFloat(fieldValue as number);
    else if (field.size === 4) address.writeU32((fieldValue as number) >>> 0);
    else if (field.size === 2) address.writeU16((fieldValue as number) & 0xffff);
    else address.writeU8((fieldValue as number) & 0xff);
  };
  write(layout, value, memory);
  return memory;
}
