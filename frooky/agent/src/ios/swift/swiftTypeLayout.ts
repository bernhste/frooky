import { IMPORTED_C_TYPES } from "./importedCTypes";
import { closingBracket, splitTopLevel } from "./swiftMethodDeclaration";

// Swift type layouts for arm64 ABI lowering and decoding (see docs/swift-abi.md).

export type SwiftPart = { offset: number; byteLength: number; float: boolean };

export type SwiftField = { name?: string; offset: number; layout: SwiftLayout };

export type SwiftEnumCase = { name: string; payload?: SwiftLayout; indirect?: boolean };

export type SwiftShape =
  | { kind: "primitive" }
  | { kind: "integer"; signed?: boolean }
  | { kind: "float" }
  | { kind: "string" }
  | { kind: "pointer" }
  | { kind: "reference"; objc: boolean; constant?: boolean }
  | { kind: "data" }
  | { kind: "date" }
  | { kind: "array"; element?: SwiftLayout }
  | { kind: "struct"; fields: SwiftField[] }
  | { kind: "tuple"; elements: SwiftField[] }
  | { kind: "optional"; wrapped: SwiftLayout }
  // Ordered by tag: payload cases first, then empty cases, each in declaration order.
  | { kind: "enum"; cases: SwiftEnumCase[] }
  | { kind: "function" }
  | { kind: "opaque"; resilient?: { kind: "struct"; fields: SwiftField[] } | { kind: "enum"; cases: SwiftEnumCase[] } };

export type SwiftLayout = {
  typeName: string;
  size: number;
  alignment: number;
  extraInhabitants: number;
  // Undefined for types passed by address (e.g. non-@frozen library types).
  parts?: SwiftPart[];
  shape: SwiftShape;
  metadata?: NativePointer;
};

export type NominalLayoutLookup = (typeName: string) => SwiftLayout | undefined;

const POINTER_SIZE = 8;
// Arbitrary large extra-inhabitant count for pointers/references/Strings where only non-zero matters.
const MANY = 0x7fffffff;

const integer = (offset: number, byteLength: number): SwiftPart => ({ offset, byteLength, float: false });

function leaf(typeName: string, size: number, extraInhabitants: number, parts: SwiftPart[], shape: SwiftShape): SwiftLayout {
  return { typeName, size, alignment: Math.min(size, POINTER_SIZE) || 1, extraInhabitants, parts, shape };
}

const primitive = (typeName: string, size: number, float = false, extraInhabitants = 0): SwiftLayout =>
  leaf(typeName, size, extraInhabitants, [{ offset: 0, byteLength: size, float }], { kind: "primitive" });

const reference = (typeName: string, objc: boolean): SwiftLayout => leaf(typeName, POINTER_SIZE, MANY, [integer(0, 8)], { kind: "reference", objc });

const pointer = (typeName: string): SwiftLayout => leaf(typeName, POINTER_SIZE, MANY, [integer(0, 8)], { kind: "pointer" });

const LEAF_LAYOUTS = new Map<string, SwiftLayout>(
  [
    ...["Swift.Int", "Swift.UInt", "Swift.Int64", "Swift.UInt64"].map((name) => primitive(name, 8)),
    ...["Swift.Int32", "Swift.UInt32"].map((name) => primitive(name, 4)),
    ...["Swift.Int16", "Swift.UInt16"].map((name) => primitive(name, 2)),
    ...["Swift.Int8", "Swift.UInt8"].map((name) => primitive(name, 1)),
    primitive("Swift.Bool", 1, false, 254),
    primitive("Swift.Double", 8, true),
    primitive("Swift.Float", 4, true),
    // Re-exporting module of CGFloat varies by SDK.
    ...["CoreGraphics.CGFloat", "CoreFoundation.CGFloat", "Foundation.CGFloat"].map((name) => primitive(name, 8, true)),
    ...["Swift.String", "Swift.Character"].map((name) => leaf(name, 16, MANY, [integer(0, 8), integer(8, 8)], { kind: "string" })),
    ...["Swift.OpaquePointer", "Swift.UnsafeRawPointer", "Swift.UnsafeMutableRawPointer"].map(pointer),
    reference("Swift.AnyObject", false),
    // Foundation.Data is @frozen (two words).
    leaf("Foundation.Data", 16, MANY, [integer(0, 8), integer(8, 8)], { kind: "data" }),
    // Foundation.Date is not @frozen: passed by address and returned via x8.
    { ...leaf("Foundation.Date", 8, 0, [], { kind: "date" }), parts: undefined },
  ].map((layout) => [layout.typeName, layout]),
);

// SDK C structs imported without Swift reflection metadata (CGFloat is Double on 64-bit).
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

// SDK C enums, option sets, and typed constants (__C.<name>) lack Swift metadata in their frameworks.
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

const TYPED_POINTERS = new Set(["Swift.UnsafePointer", "Swift.UnsafeMutablePointer", "Swift.AutoreleasingUnsafeMutablePointer"]);
const ARRAYS = new Set(["Swift.Array", "Swift.ContiguousArray"]);
const HASHED_COLLECTIONS = new Set(["Swift.Set", "Swift.Dictionary"]);

// Splits [begin, end) into 8-byte-aligned integer chunks (e.g. Double? payload passes in an x register).
function integerParts(begin: number, end: number): SwiftPart[] {
  const parts: SwiftPart[] = [];
  for (let offset = begin; offset < end;) {
    const chunkEnd = Math.min(end, (Math.floor(offset / POINTER_SIZE) + 1) * POINTER_SIZE);
    parts.push(integer(offset, chunkEnd - offset));
    offset = chunkEnd;
  }
  return parts;
}

function enumParts(payloadSize: number, size: number): SwiftPart[] {
  return [...integerParts(0, payloadSize), ...integerParts(payloadSize, size)];
}

export function optionalLayout(wrapped: SwiftLayout): SwiftLayout {
  // Types with no extra inhabitants append a tag byte (1 = nil).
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

function functionLayout(typeName: string): SwiftLayout {
  const convention = /@convention\((\w+)/.exec(typeName)?.[1];
  if (convention === "block") return reference(typeName, true);
  if (convention === "c" || convention === "thin") return leaf(typeName, 8, MANY, [integer(0, 8)], { kind: "function" });
  return leaf(typeName, 16, MANY, [integer(0, 8), integer(8, 8)], { kind: "function" });
}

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

export function genericArguments(typeName: string): [string, string[]] | undefined {
  const open = typeName.indexOf("<");
  if (open <= 0 || closingBracket(typeName, open) !== typeName.length - 1) return undefined;
  return [typeName.slice(0, open), splitTopLevel(typeName.slice(open + 1, -1))];
}

export function layoutOfTypeName(typeName: string, nominal: NominalLayoutLookup): SwiftLayout | undefined {
  const name = typeName.trim();
  // Standard library types may be declared without their Swift. prefix.
  const known = LEAF_LAYOUTS.get(name) ?? (/^[A-Za-z_]\w*$/.test(name) ? LEAF_LAYOUTS.get(`Swift.${name}`) : undefined);
  if (known) return known;

  if (isFunctionType(name)) return functionLayout(name);
  const imported = cStructLayout(name) ?? importedCTypeLayout(name);
  if (imported) return imported;
  // Type sugar accepted in hook files (swift_demangle emits canonical generic names).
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
    // Single unlabeled parenthesized type is not a tuple.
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

export function arrayLayout(typeName: string, element: SwiftLayout | undefined): SwiftLayout {
  return leaf(typeName, POINTER_SIZE, MANY, [integer(0, 8)], { kind: "array", ...(element && { element }) });
}

export function referenceLayout(typeName: string, objc: boolean): SwiftLayout {
  return reference(typeName, objc);
}

export function knownLayout(typeName: string): SwiftLayout | undefined {
  return LEAF_LAYOUTS.get(typeName) ?? cStructLayout(typeName) ?? importedCTypeLayout(typeName);
}

export function opaqueParts(size: number): SwiftPart[] {
  return integerParts(0, size);
}

// Values exceeding 4 register parts are passed by address.
export const MAX_DIRECT_PARTS = 4;

// Mirrors Clang's swiftcall lowering (clang/lib/CodeGen/SwiftCallingConv.cpp): adjacent integer parts in the same
// 8-byte chunk merge into the smallest aligned integer unit; floats stay separate.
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
