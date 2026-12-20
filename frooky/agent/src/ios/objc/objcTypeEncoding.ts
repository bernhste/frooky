// Parses Objective-C method type encodings because Frida's argumentTypes collapse all objects to pointer.
// https://developer.apple.com/library/archive/documentation/Cocoa/Conceptual/ObjCRuntimeGuide/Articles/ocrtTypeEncodings.html

const TYPE_QUALIFIERS = new Set(["r", "n", "N", "o", "O", "R", "V", "A"]);

const CLOSING: Record<string, string> = { "{": "}", "(": ")", "[": "]" };

const PRIMITIVE_NAMES: Record<string, string> = {
  c: "char",
  i: "int",
  s: "short",
  l: "long",
  q: "long long",
  C: "unsigned char",
  I: "unsigned int",
  S: "unsigned short",
  L: "unsigned long",
  Q: "unsigned long long",
  f: "float",
  d: "double",
  // C bool on arm64; signed char ('c') on other architectures.
  B: "BOOL",
  v: "void",
  "*": "char *",
  "@": "id",
  "#": "Class",
  ":": "SEL",
};

export type ObjcCallTypes = {
  returnType: NativeFunctionReturnType;
  argTypes: NativeFunctionArgumentType[];
};

type ScalarLayout = { kind: "scalar"; type: string; fridaType: string; size: number; align: number };
export type StructLayout = { kind: "struct"; name: string; size: number; align: number; fields: StructField[] };
type ArrayLayout = { kind: "array"; size: number; align: number; element: ValueLayout; count: number };
export type ValueLayout = ScalarLayout | StructLayout | ArrayLayout;
export type StructField = { name?: string; offset: number; layout: ValueLayout };

export type ObjcMethodSignature = {
  returnType: string;
  argTypes: string[];
  // Only of a method with a struct by value: the types to call it with, undefined if Frida can't pass on one of them.
  structCallTypes?: ObjcCallTypes;
  // The structs by value that frooky knows the layout of.
  structLayouts?: { args: (StructLayout | undefined)[]; returns?: StructLayout };
};

// The C type, Frida type and size. Integers of 64 bits are pointers for Frida, so that each value is a number or a
// NativePointer. `l` has 32 bits also on arm64.
const SCALARS: Record<string, [type: string, fridaType: string, size: number]> = {
  c: ["char", "int8", 1],
  C: ["unsigned char", "uint8", 1],
  B: ["BOOL", "uint8", 1],
  s: ["short", "int16", 2],
  S: ["unsigned short", "uint16", 2],
  i: ["int", "int32", 4],
  I: ["unsigned int", "uint32", 4],
  l: ["int", "int32", 4],
  L: ["unsigned int", "uint32", 4],
  q: ["long long", "pointer", 8],
  Q: ["unsigned long long", "pointer", 8],
  f: ["float", "float", 4],
  d: ["double", "double", 8],
};

function readType(encoding: string, pos: number): [type: string, next: number] {
  while (pos < encoding.length && TYPE_QUALIFIERS.has(encoding[pos])) pos++;

  const typeStart = pos;
  const c = encoding[pos++];
  if (c === undefined) throw new Error(`Unexpected end of type encoding '${encoding}'.`);

  if (c === "@") {
    if (encoding[pos] === "?") {
      pos++;
    } else if (encoding[pos] === '"') {
      pos = encoding.indexOf('"', pos + 1) + 1;
      if (pos === 0) throw new Error(`Unterminated class name in type encoding '${encoding}'.`);
    }
  } else if (c === "^") {
    [, pos] = readType(encoding, pos);
  } else if (c in CLOSING) {
    const open = c;
    const close = CLOSING[c];
    let depth = 1;
    while (depth > 0) {
      if (pos >= encoding.length) throw new Error(`Unbalanced '${open}' in type encoding '${encoding}'.`);
      if (encoding[pos] === open) depth++;
      else if (encoding[pos] === close) depth--;
      pos++;
    }
  } else if (c === "b") {
    while (/\d/.test(encoding[pos] ?? "")) pos++;
  }

  const type = encoding.slice(typeStart, pos);
  // Skip stack frame offset digits.
  while (/\d/.test(encoding[pos] ?? "")) pos++;
  return [type, pos];
}

export function objcTypeNameFromEncoding(encoding: string): string {
  const c = encoding[0];
  if (c === "@" && encoding[1] === "?") return "block";
  if (c === "@" && encoding[1] === '"') return `${encoding.slice(2, -1)} *`;
  if (c === "^") {
    const pointee = objcTypeNameFromEncoding(encoding.slice(1));
    return pointee in POINTEE_NAMES ? `${pointee} *` : pointee.endsWith("*") ? `${pointee}*` : "void *";
  }
  if (c === "{") return `struct ${/^\{([^=}]*)/.exec(encoding)?.[1] || "?"}`;
  if (c === "(") return `union ${/^\(([^=)]*)/.exec(encoding)?.[1] || "?"}`;
  if (c === "[") return "array";
  if (c === "b") return "bitfield";
  return PRIMITIVE_NAMES[c] ?? "unknown";
}

const POINTEE_NAMES: Record<string, true> = Object.fromEntries(
  Object.values(PRIMITIVE_NAMES)
    .filter((name) => !["block", "SEL", "Class", "char *"].includes(name))
    .map((name) => [name, true]),
);

const alignUp = (offset: number, align: number) => Math.ceil(offset / align) * align;

// undefined for a type whose place in a call the encoding doesn't tell: a union, a bit field, a vector (an empty struct),
// and a C++ class, which is passed by address if it has a copy constructor or a destructor.
export function layoutFromEncoding(encoding: string): ValueLayout | undefined {
  const c = encoding[0];
  if (c === "{") {
    const fieldsStart = encoding.indexOf("=") + 1;
    if (fieldsStart === 0 || /[<:]/.test(encoding.slice(0, fieldsStart))) return undefined;
    const fields = fieldsFromEncoding(encoding, fieldsStart);
    if (!fields?.length) return undefined;
    const align = Math.max(...fields.map(({ layout }) => layout.align));
    const last = fields[fields.length - 1];
    return { kind: "struct", name: encoding.slice(1, fieldsStart - 1), size: alignUp(last.offset + last.layout.size, align), align, fields };
  }
  if (c === "[") {
    const digits = /^\[(\d+)/.exec(encoding)?.[1] ?? "0";
    const count = Number(digits);
    const element = fieldsFromEncoding(encoding, 1 + digits.length)?.[0]?.layout;
    return element && count > 0 ? { kind: "array", size: count * element.size, align: element.align, element, count } : undefined;
  }
  if (c in SCALARS) {
    const [type, fridaType, size] = SCALARS[c];
    return { kind: "scalar", type, fridaType, size, align: size };
  }
  return "*@#:^".includes(c) ? { kind: "scalar", type: objcTypeNameFromEncoding(encoding), fridaType: "pointer", size: 8, align: 8 } : undefined;
}

function fieldsFromEncoding(encoding: string, start: number): StructField[] | undefined {
  const fields: StructField[] = [];
  let name: string | undefined;
  let end = 0;
  for (let pos = start; pos < encoding.length - 1;) {
    if (encoding[pos] === '"') {
      const nameEnd = encoding.indexOf('"', pos + 1);
      name = encoding.slice(pos + 1, nameEnd);
      pos = nameEnd + 1;
      continue;
    }
    const [type, next] = readType(encoding, pos);
    const layout = layoutFromEncoding(type);
    if (layout === undefined) return undefined;
    const offset = alignUp(end, layout.align);
    fields.push({ ...(name && { name }), offset, layout });
    end = offset + layout.size;
    name = undefined;
    pos = next;
  }
  return fields;
}

function fridaTypeOf(layout: ValueLayout): NativeFunctionArgumentType {
  if (layout.kind === "scalar") return layout.fridaType as NativeFunctionArgumentType;
  const types =
    layout.kind === "struct" ? layout.fields.map((field) => fridaTypeOf(field.layout)) : new Array(layout.count).fill(fridaTypeOf(layout.element));
  return types as unknown as NativeFunctionArgumentType;
}

const PASSED_BY_VALUE = /^[{([b]/;

export function parseObjcMethodEncoding(encoding: string): ObjcMethodSignature {
  const types: string[] = [];
  let pos = 0;
  while (pos < encoding.length) {
    const [type, next] = readType(encoding, pos);
    types.push(type);
    pos = next;
  }
  if (types.length < 3) {
    throw new Error(`Type encoding '${encoding}' does not describe a method.`);
  }
  const [returnEncoding, , , ...argEncodings] = types;
  const signature = { returnType: objcTypeNameFromEncoding(returnEncoding), argTypes: argEncodings.map(objcTypeNameFromEncoding) };
  if (!types.some((type) => PASSED_BY_VALUE.test(type))) return signature;

  // C passes an array as a pointer to it, so one by value is nothing a call can have.
  const layoutOf = (type: string) => (type[0] === "[" ? undefined : layoutFromEncoding(type));
  const structOf = (layout: ValueLayout | undefined) => (layout?.kind === "struct" ? layout : undefined);
  const args = argEncodings.map(layoutOf);
  const returns = layoutOf(returnEncoding);
  const returnType = returnEncoding === "v" ? "void" : returns && fridaTypeOf(returns);
  return {
    ...signature,
    structLayouts: { args: args.map(structOf), returns: structOf(returns) },
    ...(returnType !== undefined &&
      !args.includes(undefined) && {
        structCallTypes: { returnType: returnType as NativeFunctionReturnType, argTypes: args.map((layout) => fridaTypeOf(layout!)) },
      }),
  };
}
