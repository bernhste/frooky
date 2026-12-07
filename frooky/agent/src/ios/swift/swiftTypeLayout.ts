import { IMPORTED_C_TYPES } from "./importedCTypes";
import { closingBracket, splitTopLevel } from "./swiftMethodDeclaration";

// The layout of a Swift type as the calling convention and the decoders need it: its size, the parts it is split into
// to be passed in registers, and what its bytes are. Built from a demangled type name here, and from the type metadata
// of the Swift runtime for the types of a module (swiftRuntimeLayout.ts). See docs/swift-abi.md.

// A typed part of a value: an integer (also a pointer or a reference) or a floating-point number of `byteLength` bytes
// at `offset` in the value
export type SwiftPart = { offset: number; byteLength: number; float: boolean };

export type SwiftField = { name?: string; offset: number; layout: SwiftLayout };

// A case of an enum. `payload` is undefined for a case without one; an `indirect` case's payload is in a box.
export type SwiftEnumCase = { name: string; payload?: SwiftLayout; indirect?: boolean };

// What the bytes of a value are, for the decoders
export type SwiftShape =
  // an integer, `Bool` or floating-point type of the standard library, read by its type name
  | { kind: "primitive" }
  // an integer of the layout's size, e.g. an enum or option set imported from C
  | { kind: "integer"; signed?: boolean }
  // a 32- or 64-bit IEEE 754 float, e.g. a typed constant imported from C
  | { kind: "float" }
  | { kind: "string" }
  | { kind: "pointer" }
  // a class instance, of an Objective-C class or not; `constant`: an object typed constant imported from C, e.g.
  // `__C.NSURLResourceKey`, decoded as its raw value
  | { kind: "reference"; objc: boolean; constant?: boolean }
  | { kind: "data" }
  | { kind: "date" }
  | { kind: "array"; element?: SwiftLayout }
  | { kind: "struct"; fields: SwiftField[] }
  | { kind: "tuple"; elements: SwiftField[] }
  | { kind: "optional"; wrapped: SwiftLayout }
  // the cases in the order of their tags: the cases with a payload first, then the others, each in declaration order
  | { kind: "enum"; cases: SwiftEnumCase[] }
  // a closure, its function first
  | { kind: "function" }
  // bytes frooky doesn't know the meaning of, e.g. a builtin type, or a struct or enum of a library whose layout is
  // private to it: `resilient` has its fields or cases as its metadata gives them at run time, if the library has
  // reflection metadata
  | { kind: "opaque"; resilient?: { kind: "struct"; fields: SwiftField[] } | { kind: "enum"; cases: SwiftEnumCase[] } };

export type SwiftLayout = {
  // as demangled names write it, e.g. `Swift.Optional<Swift.Int>`
  typeName: string;
  size: number;
  alignment: number;
  // the number of bit patterns no value uses: an Optional takes one of them for nil instead of a tag byte
  extraInhabitants: number;
  // the typed parts in order, as the Swift compiler hands them to the calling convention, or undefined for a type passed
  // by address: one whose layout its callers don't know, e.g. a library's struct that isn't `@frozen`
  parts?: SwiftPart[];
  shape: SwiftShape;
  // the type metadata of the Swift runtime, if known: the decoders ask its value witnesses for an enum's case
  metadata?: NativePointer;
};

// Looks up a type the rules below don't know by its name, e.g. a struct of the app, in the Swift runtime
export type NominalLayoutLookup = (typeName: string) => SwiftLayout | undefined;

const POINTER_SIZE = 8;
// the extra inhabitants of a pointer, a reference or a String: many, the exact number doesn't matter here
const MANY = 0x7fffffff;

const integer = (offset: number, byteLength: number): SwiftPart => ({ offset, byteLength, float: false });

function leaf(typeName: string, size: number, extraInhabitants: number, parts: SwiftPart[], shape: SwiftShape): SwiftLayout {
  return { typeName, size, alignment: Math.min(size, POINTER_SIZE) || 1, extraInhabitants, parts, shape };
}

const primitive = (typeName: string, size: number, float = false, extraInhabitants = 0): SwiftLayout =>
  leaf(typeName, size, extraInhabitants, [{ offset: 0, byteLength: size, float }], { kind: "primitive" });

const reference = (typeName: string, objc: boolean): SwiftLayout => leaf(typeName, POINTER_SIZE, MANY, [integer(0, 8)], { kind: "reference", objc });

const pointer = (typeName: string): SwiftLayout => leaf(typeName, POINTER_SIZE, MANY, [integer(0, 8)], { kind: "pointer" });

// Types whose layout frooky knows by name. `Swift.Bool` leaves 254 of its 256 bit patterns unused.
const LEAF_LAYOUTS = new Map<string, SwiftLayout>(
  [
    ...["Swift.Int", "Swift.UInt", "Swift.Int64", "Swift.UInt64"].map((name) => primitive(name, 8)),
    ...["Swift.Int32", "Swift.UInt32"].map((name) => primitive(name, 4)),
    ...["Swift.Int16", "Swift.UInt16"].map((name) => primitive(name, 2)),
    ...["Swift.Int8", "Swift.UInt8"].map((name) => primitive(name, 1)),
    primitive("Swift.Bool", 1, false, 254),
    primitive("Swift.Double", 8, true),
    primitive("Swift.Float", 4, true),
    // CGFloat is defined in CoreFoundation and re-exported, the module depends on the SDK
    ...["CoreGraphics.CGFloat", "CoreFoundation.CGFloat", "Foundation.CGFloat"].map((name) => primitive(name, 8, true)),
    // a String is two words; a Character is a String
    ...["Swift.String", "Swift.Character"].map((name) => leaf(name, 16, MANY, [integer(0, 8), integer(8, 8)], { kind: "string" })),
    ...["Swift.OpaquePointer", "Swift.UnsafeRawPointer", "Swift.UnsafeMutableRawPointer"].map(pointer),
    reference("Swift.AnyObject", false),
    // Foundation's `Data`, `@frozen`: two words, its bytes inline or a reference to its storage
    leaf("Foundation.Data", 16, MANY, [integer(0, 8), integer(8, 8)], { kind: "data" }),
    // Foundation's `Date`, the seconds since 2001 as a Double. Not `@frozen`: passed by address, returned at x8; a
    // callee may leave a copy in d0 too
    { ...leaf("Foundation.Date", 8, 0, [], { kind: "date" }), parts: undefined },
  ].map((layout) => [layout.typeName, layout]),
);

// C structs of the SDK that Swift imports without reflection metadata, by their fields; CGFloat is a Double on 64-bit
const C_STRUCTS: Record<string, [string, string][]> = {
  "__C.CGPoint": [
    ["x", "Swift.Double"],
    ["y", "Swift.Double"],
  ],
  "__C.CGSize": [
    ["width", "Swift.Double"],
    ["height", "Swift.Double"],
  ],
  "__C.CGVector": [
    ["dx", "Swift.Double"],
    ["dy", "Swift.Double"],
  ],
  "__C.CGRect": [
    ["origin", "__C.CGPoint"],
    ["size", "__C.CGSize"],
  ],
  "__C._NSRange": [
    ["location", "Swift.Int"],
    ["length", "Swift.Int"],
  ],
};

function cStructLayout(typeName: string): SwiftLayout | undefined {
  const fields = C_STRUCTS[typeName];
  if (!fields) return undefined;
  const tuple = tupleLayout(
    fields.map(([, type]) => cStructLayout(type) ?? LEAF_LAYOUTS.get(type)!),
    fields.map(([name]) => name),
  );
  return { ...tuple, typeName, shape: { kind: "struct", fields: tuple.shape.kind === "tuple" ? tuple.shape.elements : [] } };
}

// A type imported from C without reflection metadata, e.g. an option set like `__C.NSDataWritingOptions` or an
// `NS_ENUM`: an integer of its size
export function importedIntegerLayout(typeName: string, size: number, signed = false): SwiftLayout {
  return {
    typeName,
    size,
    alignment: size || 1,
    extraInhabitants: 0,
    parts: opaqueParts(size),
    shape: { kind: "integer", ...(signed && { signed: true }) },
  };
}

type ImportedCKind = "int8" | "uint8" | "int16" | "uint16" | "int32" | "uint32" | "int64" | "uint64" | "float" | "double" | "object";

const IMPORTED_C_LAYOUTS: Record<ImportedCKind, (typeName: string) => SwiftLayout> = {
  int8: (name) => importedIntegerLayout(name, 1, true),
  uint8: (name) => importedIntegerLayout(name, 1),
  int16: (name) => importedIntegerLayout(name, 2, true),
  uint16: (name) => importedIntegerLayout(name, 2),
  int32: (name) => importedIntegerLayout(name, 4, true),
  uint32: (name) => importedIntegerLayout(name, 4),
  int64: (name) => importedIntegerLayout(name, 8, true),
  uint64: (name) => importedIntegerLayout(name, 8),
  float: (name) => leaf(name, 4, 0, [{ offset: 0, byteLength: 4, float: true }], { kind: "float" }),
  double: (name) => leaf(name, 8, 0, [{ offset: 0, byteLength: 8, float: true }], { kind: "float" }),
  object: (name) => ({ ...reference(name, true), shape: { kind: "reference", objc: true, constant: true } }),
};

let importedCTypesByName: Map<string, ImportedCKind> | undefined;

// C enums, option sets and typed constants of the iOS SDK (`__C.<name>`), which have no Swift metadata in the
// framework that declares them
function importedCTypeLayout(typeName: string): SwiftLayout | undefined {
  if (!typeName.startsWith("__C.")) return undefined;
  if (!importedCTypesByName) {
    importedCTypesByName = new Map();
    for (const [kind, names] of Object.entries(IMPORTED_C_TYPES)) {
      for (const name of names.split(" ")) {
        if (name) importedCTypesByName.set(name, kind as ImportedCKind);
      }
    }
  }
  const kind = importedCTypesByName.get(typeName.slice(4));
  return kind && IMPORTED_C_LAYOUTS[kind](typeName);
}

// generic types of the standard library frooky knows the layout of, by their arguments
const TYPED_POINTERS = new Set(["Swift.UnsafePointer", "Swift.UnsafeMutablePointer", "Swift.AutoreleasingUnsafeMutablePointer"]);
const ARRAYS = new Set(["Swift.Array", "Swift.ContiguousArray"]);
// a reference to their storage; frooky doesn't decode their elements yet
const HASHED_COLLECTIONS = new Set(["Swift.Set", "Swift.Dictionary"]);

// The integer parts of the bytes from `begin` to `end`, one per 8-byte chunk they cover, as an enum's payload and tag
// are passed: e.g. the Double of a `Double?` is in an x register
function integerParts(begin: number, end: number): SwiftPart[] {
  const parts: SwiftPart[] = [];
  for (let offset = begin; offset < end;) {
    const chunkEnd = Math.min(end, (Math.floor(offset / POINTER_SIZE) + 1) * POINTER_SIZE);
    parts.push(integer(offset, chunkEnd - offset));
    offset = chunkEnd;
  }
  return parts;
}

// An enum's payload as integers, then its tag in the bytes after the largest payload, if it has a tag byte
function enumParts(payloadSize: number, size: number): SwiftPart[] {
  return [...integerParts(0, payloadSize), ...integerParts(payloadSize, size)];
}

export function optionalLayout(wrapped: SwiftLayout): SwiftLayout {
  // without an unused bit pattern for nil, a tag byte follows the value: 1 for nil
  const tagged = wrapped.extraInhabitants === 0;
  const size = tagged ? wrapped.size + 1 : wrapped.size;
  return {
    typeName: `Swift.Optional<${wrapped.typeName}>`,
    size,
    alignment: wrapped.alignment,
    extraInhabitants: tagged ? 0 : wrapped.extraInhabitants - 1,
    parts: wrapped.parts && enumParts(wrapped.size, size),
    shape: { kind: "optional", wrapped },
  };
}

const alignUp = (offset: number, alignment: number) => Math.ceil(offset / alignment) * alignment;

// A tuple, or a struct whose field offsets aren't given: each element at the next offset aligned for it
export function tupleLayout(elements: SwiftLayout[], names?: (string | undefined)[]): SwiftLayout {
  let offset = 0;
  const fields = elements.map((layout, i) => {
    offset = alignUp(offset, layout.alignment);
    const field: SwiftField = { ...(names?.[i] && { name: names[i] }), offset, layout };
    offset += layout.size;
    return field;
  });
  return {
    typeName: `(${elements.map((layout) => layout.typeName).join(", ")})`,
    ...aggregate(fields, offset),
    shape: { kind: "tuple", elements: fields },
  };
}

// The size, alignment, extra inhabitants and parts of a struct or tuple of these fields: its parts are those of its
// fields; one with a field passed by address is passed by address too
export function aggregate(fields: SwiftField[], size: number): Pick<SwiftLayout, "size" | "alignment" | "extraInhabitants" | "parts"> {
  const parts = fields.every((field) => field.layout.parts)
    ? fields.flatMap((field) => field.layout.parts!.map((part) => ({ ...part, offset: part.offset + field.offset })))
    : undefined;
  return {
    size,
    alignment: Math.max(1, ...fields.map((field) => field.layout.alignment)),
    extraInhabitants: Math.max(0, ...fields.map((field) => field.layout.extraInhabitants)),
    parts,
  };
}

// An enum of these cases, its size and extra inhabitants from its value witnesses. The cases with a payload come first.
export function enumLayout(
  typeName: string,
  layout: Pick<SwiftLayout, "size" | "alignment" | "extraInhabitants" | "metadata">,
  cases: SwiftEnumCase[],
): SwiftLayout {
  const payloads = cases.filter((c) => c.payload).map((c) => (c.indirect ? reference(c.payload!.typeName, false) : c.payload!));
  const payloadSize = Math.max(0, ...payloads.map((payload) => payload.size));
  const parts = payloads.every((payload) => payload.parts) ? enumParts(payloadSize, layout.size) : undefined;
  return { typeName, ...layout, parts, shape: { kind: "enum", cases } };
}

// what a function type is passed as, by its convention, e.g. `@convention(c) (Swift.Int32) -> ()`
function functionLayout(typeName: string): SwiftLayout {
  const convention = /@convention\((\w+)/.exec(typeName)?.[1];
  // an Objective-C block is an object
  if (convention === "block") return reference(typeName, true);
  // a C function pointer or a function without a context
  if (convention === "c" || convention === "thin") return leaf(typeName, 8, MANY, [integer(0, 8)], { kind: "function" });
  // a closure: its function and its context, 0 if it captures nothing
  return leaf(typeName, 16, MANY, [integer(0, 8), integer(8, 8)], { kind: "function" });
}

// whether `->` appears outside of brackets, as in a function type `(Swift.Int) -> Swift.Int`
function isFunctionType(typeName: string): boolean {
  for (let i = 0; i < typeName.length; i++) {
    const c = typeName[i];
    if (c === "(" || c === "[" || c === "<") {
      const close = closingBracket(typeName, i);
      if (close === -1) return false;
      i = close;
    } else if (typeName.startsWith(" -> ", i)) {
      return true;
    }
  }
  return false;
}

// `name<A, B>` as its name and arguments, if the brackets enclose the rest
export function genericArguments(typeName: string): [string, string[]] | undefined {
  const open = typeName.indexOf("<");
  if (open <= 0 || closingBracket(typeName, open) !== typeName.length - 1) return undefined;
  return [typeName.slice(0, open), splitTopLevel(typeName.slice(open + 1, -1))];
}

// The layout of the type a demangled name writes, e.g. `Swift.Optional<MyApp.Point>`, `(Swift.Int, Swift.Double)` or
// `[Swift.String]`, or undefined for a type frooky doesn't know the layout of, e.g. a generic parameter `A` or a
// protocol. `nominal` looks up the types of the modules, also generic ones, e.g. `Swift.Range<Swift.Int>`.
export function layoutOfTypeName(typeName: string, nominal: NominalLayoutLookup): SwiftLayout | undefined {
  const name = typeName.trim();
  // a type of the standard library can be declared without its module, e.g. `Int?`
  const known = LEAF_LAYOUTS.get(name) ?? (/^[A-Za-z_]\w*$/.test(name) ? LEAF_LAYOUTS.get(`Swift.${name}`) : undefined);
  if (known) return known;

  if (isFunctionType(name)) return functionLayout(name);
  const imported = cStructLayout(name) ?? importedCTypeLayout(name);
  if (imported) return imported;
  // sugar, which `swift_demangle` doesn't write, but a hook file may: `T?`, `[T]`, `[K : V]`
  if (name.endsWith("?")) return withLayout(layoutOfTypeName(name.slice(0, -1), nominal), optionalLayout);
  if (name.startsWith("[") && closingBracket(name, 0) === name.length - 1) {
    const inner = name.slice(1, -1);
    if (/ : /.test(inner)) return reference(`Swift.Dictionary<${inner.replace(" : ", ", ")}>`, false);
    return arrayLayout(`Swift.Array<${inner}>`, layoutOfTypeName(inner, nominal));
  }
  if (name.startsWith("(") && closingBracket(name, 0) === name.length - 1) {
    const elements = splitTopLevel(name.slice(1, -1)).map((element) => /^(?:([A-Za-z_]\w*): )?(.+)$/.exec(element)!);
    const layouts = elements.map(([, , type]) => layoutOfTypeName(type, nominal));
    if (layouts.some((layout) => !layout)) return undefined;
    // a tuple of one element is that element, e.g. `(Swift.Int)`
    if (layouts.length === 1 && !elements[0][1]) return layouts[0];
    return tupleLayout(
      layouts as SwiftLayout[],
      elements.map(([, label]) => label),
    );
  }

  const generic = genericArguments(name);
  if (generic) {
    const [base, args] = generic;
    if (base === "Swift.Optional" && args.length === 1) return withLayout(layoutOfTypeName(args[0], nominal), optionalLayout);
    if (ARRAYS.has(base) && args.length === 1) return arrayLayout(name, layoutOfTypeName(args[0], nominal));
    if (HASHED_COLLECTIONS.has(base)) return reference(name, false);
    if (TYPED_POINTERS.has(base)) return pointer(name);
  }
  return nominal(name);
}

function withLayout(layout: SwiftLayout | undefined, f: (layout: SwiftLayout) => SwiftLayout): SwiftLayout | undefined {
  return layout && f(layout);
}

// An Array: a reference to its storage. Its elements are decoded if their layout is known.
export function arrayLayout(typeName: string, element: SwiftLayout | undefined): SwiftLayout {
  return leaf(typeName, POINTER_SIZE, MANY, [integer(0, 8)], { kind: "array", ...(element && { element }) });
}

export function referenceLayout(typeName: string, objc: boolean): SwiftLayout {
  return reference(typeName, objc);
}

export function knownLayout(typeName: string): SwiftLayout | undefined {
  return LEAF_LAYOUTS.get(typeName) ?? cStructLayout(typeName) ?? importedCTypeLayout(typeName);
}

// the integer parts of a value of `size` bytes whose meaning frooky doesn't know, e.g. a builtin integer
export function opaqueParts(size: number): SwiftPart[] {
  return integerParts(0, size);
}

// a value takes at most this many registers; one of more parts is passed by address
export const MAX_DIRECT_PARTS = 4;

// The registers' worth of parts a value is passed in, as Clang's `swiftcall` lowering merges them
// (clang/lib/CodeGen/SwiftCallingConv.cpp): integer parts in the same 8-byte chunk become one integer of the smallest
// aligned unit covering them, e.g. a struct of two Int32 is one x register; floating-point parts stay apart.
export function lowerParts(parts: SwiftPart[]): SwiftPart[] {
  const sameChunk = (a: number, b: number) => Math.floor(a / POINTER_SIZE) === Math.floor(b / POINTER_SIZE);
  const entries = parts.map((part) => ({ begin: part.offset, end: part.offset + part.byteLength, float: part.float, opaque: false }));
  for (let i = 1; i < entries.length; i++) {
    const [first, second] = [entries[i - 1], entries[i]];
    if (!first.float && !second.float && sameChunk(first.end - 1, second.begin)) {
      first.opaque = second.opaque = true;
      first.end = second.begin;
    }
  }

  const lowered: SwiftPart[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry.opaque) {
      lowered.push({ offset: entry.begin, byteLength: entry.end - entry.begin, float: entry.float });
      continue;
    }
    let { begin, end } = entry;
    while (i + 1 < entries.length && entries[i + 1].opaque && entries[i + 1].begin === end) end = entries[++i].end;
    // one integer per chunk: the smallest aligned unit that covers the bytes of the range in it
    while (begin < end) {
      const chunkEnd = (Math.floor(begin / POINTER_SIZE) + 1) * POINTER_SIZE;
      const localEnd = Math.min(end, chunkEnd);
      let unitSize = 1;
      while (Math.floor(begin / unitSize) * unitSize + unitSize < localEnd) unitSize *= 2;
      lowered.push(integer(Math.floor(begin / unitSize) * unitSize, unitSize));
      begin = localEnd;
    }
  }
  return lowered;
}
