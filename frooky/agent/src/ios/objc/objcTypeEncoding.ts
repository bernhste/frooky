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

export type ObjcMethodSignature = {
  returnType: string;
  argTypes: string[];
  // Only of a method with a struct by value: the types to call it with, undefined if Frida can't pass on one of them.
  structCallTypes?: ObjcCallTypes;
};

// Integers of 64 bits are pointers, so that each value is a number or a NativePointer. `l` has 32 bits also on arm64.
const FRIDA_TYPES: Record<string, string> = {
  c: "int8",
  C: "uint8",
  B: "uint8",
  s: "int16",
  S: "uint16",
  i: "int32",
  I: "uint32",
  l: "int32",
  L: "uint32",
  q: "pointer",
  Q: "pointer",
  f: "float",
  d: "double",
  v: "void",
  "*": "pointer",
  "@": "pointer",
  "#": "pointer",
  ":": "pointer",
  "^": "pointer",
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

// undefined for a type whose place in a call the encoding doesn't tell: a union, a bit field, a vector (an empty struct),
// and a C++ class, which is passed by address if it has a copy constructor or a destructor.
export function fridaTypeFromEncoding(encoding: string): NativeFunctionArgumentType | undefined {
  const c = encoding[0];
  if (c === "{") {
    const fieldsStart = encoding.indexOf("=") + 1;
    if (fieldsStart === 0 || /[<:]/.test(encoding.slice(0, fieldsStart))) return undefined;
    return structOf(encoding, fieldsStart);
  }
  if (c === "[") {
    const count = /^\[(\d+)/.exec(encoding)?.[1] ?? "0";
    const element = structOf(encoding, 1 + count.length);
    return element && Number(count) > 0 ? (new Array(Number(count)).fill(element) as unknown as NativeFunctionArgumentType) : undefined;
  }
  return FRIDA_TYPES[c] as NativeFunctionArgumentType | undefined;
}

function structOf(encoding: string, fieldsStart: number): NativeFunctionArgumentType | undefined {
  const fields: NativeFunctionArgumentType[] = [];
  for (let pos = fieldsStart; pos < encoding.length - 1;) {
    if (encoding[pos] === '"') {
      // The name of a field.
      pos = encoding.indexOf('"', pos + 1) + 1;
      continue;
    }
    const [type, next] = readType(encoding, pos);
    const field = fridaTypeFromEncoding(type);
    if (field === undefined) return undefined;
    fields.push(field);
    pos = next;
  }
  return fields.length > 0 ? (fields as unknown as NativeFunctionArgumentType) : undefined;
}

const PASSED_BY_VALUE = /^[{([b]/;

function structCallTypesOf(returnType: string, argTypes: string[]): ObjcCallTypes | undefined {
  if (![returnType, ...argTypes].some((type) => PASSED_BY_VALUE.test(type))) return undefined;
  const fridaTypes = [returnType, ...argTypes].map(fridaTypeFromEncoding);
  // C passes an array as a pointer to it, so one by value is nothing a call can have.
  if (fridaTypes.includes(undefined) || argTypes.some((type) => type[0] === "[")) return undefined;
  const [fridaReturnType, ...fridaArgTypes] = fridaTypes as NativeFunctionArgumentType[];
  return { returnType: fridaReturnType as NativeFunctionReturnType, argTypes: fridaArgTypes };
}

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
  const argTypes = types.slice(3);
  const structCallTypes = structCallTypesOf(types[0], argTypes);
  return {
    returnType: objcTypeNameFromEncoding(types[0]),
    argTypes: argTypes.map(objcTypeNameFromEncoding),
    ...(structCallTypes && { structCallTypes }),
  };
}
