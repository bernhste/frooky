import { appCaller, findFunctions, findSymbol, mangledIdentifier, moduleOfType, pointerNames, witnessTable } from "./probeSupport";

// The type catalog of the Swift ABI probe: where the compiler puts each kind of Swift value, as argument and as return
// value, see docs/swift-abi.md. Each entry hooks a `pass...` function of the app's MastgAbiCatalog, calls the `call...`
// function that calls it with markers, and looks for each part of each value: in the registers and the stack words on
// entry, and in the registers on leave, directly or at an address one of them holds.

const CATALOG_TYPE = "MASTestApp.MastgAbiCatalog";

// A part of a value, at `offset` in the value's bytes, that the probe looks for:
// - `bits`: its `size` bytes as a hex number, e.g. `3ff8000000000000` for the Double 1.5
// - `objectBits`: a reference to an object with these 8 bytes at `objectOffset`, e.g. an Array's first element
// - `code`: a pointer to code, e.g. the function of a closure
// - `symbol`: the address of an exported symbol of `module`, e.g. `$sSiN`, the type metadata of Swift.Int
// - `demangled`: the address of a symbol with this demangled name in the module that defines the type `inModuleOf`,
//   e.g. type metadata
// - `conformance`: the witness table of a type's conformance to a protocol, from the Swift runtime
type Part = { name: string; offset: number } & (
  | { size: number; bits: string }
  | { objectOffset: number; objectBits: string }
  | { code: true }
  | { module: string; symbol: string }
  | { inModuleOf: string; demangled: string }
  | { conformance: { type: string; protocol: string } }
);

// A value without parts is one whose bits the probe can't predict, e.g. a nil String?: the report's registers show it
type Value = { type: string; parts: Part[] };

// `function` is the name the demangled symbol continues with after `<type>.`, e.g. `passInt(`; `type` is
// MastgAbiCatalog unless it is given. The caller is a function of MastgAbiCatalog.
type CatalogEntry = { label: string; caller: string; type?: string; function: string; args: Value[]; returns?: Value };

// The markers of MastgAbiCatalog: Ints 0x0A0A0A0A0A0A0A01 to ...09, Doubles 1.5 to 9.5
function intMarker(k: number): string {
  return `0a0a0a0a0a0a0a${k.toString(16).padStart(2, "0")}`;
}

function doubleMarker(k: number): number {
  return k + 0.5;
}

// little-endian bytes as a hex number
function hexOf(bytes: Uint8Array | number[]): string {
  return [...bytes]
    .reverse()
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function floatBits(value: number, size: 4 | 8): string {
  const view = new DataView(new ArrayBuffer(size));
  if (size === 8) view.setFloat64(0, value, true);
  else view.setFloat32(0, value, true);
  return hexOf(new Uint8Array(view.buffer));
}

// an integer of up to 4 bytes in two's complement, e.g. `fe` for the Int8 -2
function intBits(value: number, size: 1 | 2 | 4): string {
  const range = 2 ** (8 * size);
  return (((value % range) + range) % range).toString(16).padStart(size * 2, "0");
}

// The two words of an ASCII String of up to 15 bytes, which Swift keeps in the String itself: the bytes, then 0xE0 plus
// the count in the last byte, e.g. `0000796b6f6f7266` and `e600000000000000` for "frooky"
function sizedInt(type: string, value: number, size: 1 | 2 | 4): Value {
  return { type, parts: [{ name: String(value), offset: 0, size, bits: intBits(value, size) }] };
}

// "frooky" as Data: up to 14 bytes, Data keeps them in its own words
function dataFrooky(type = "Data"): Value {
  return { type, parts: [{ name: '"frooky" bytes', offset: 0, size: 6, bits: hexOf(Array.from("frooky", (char) => char.charCodeAt(0))) }] };
}

function smallStringWords(text: string): [string, string] {
  const bytes = new Array<number>(16).fill(0);
  Array.from(text).forEach((char, i) => (bytes[i] = char.charCodeAt(0)));
  bytes[15] = 0xe0 + text.length;
  return [hexOf(bytes.slice(0, 8)), hexOf(bytes.slice(8))];
}

const int = (k: number): Value => ({ type: "Int", parts: [{ name: `Int ${k}`, offset: 0, size: 8, bits: intMarker(k) }] });
const double = (k: number): Value => ({
  type: "Double",
  parts: [{ name: `Double ${doubleMarker(k)}`, offset: 0, size: 8, bits: floatBits(doubleMarker(k), 8) }],
});
const bool = (value: boolean): Value => ({ type: "Bool", parts: [{ name: String(value), offset: 0, size: 1, bits: value ? "01" : "00" }] });
const string = (text: string, type = "String"): Value => {
  const [low, high] = smallStringWords(text);
  return {
    type,
    parts: [
      { name: `"${text}" bytes`, offset: 0, size: 8, bits: low },
      { name: `"${text}" count and flags`, offset: 8, size: 8, bits: high },
    ],
  };
};
const unpredictable = (type: string): Value => ({ type, parts: [] });
const ints = (type: string, ks: number[]): Value => ({
  type,
  parts: ks.map((k, i) => ({ name: `Int ${k}`, offset: 8 * i, size: 8, bits: intMarker(k) })),
});

export const CATALOG: CatalogEntry[] = [
  { label: "Int", caller: "callInt", function: "passInt(", args: [int(1)], returns: int(1) },
  {
    label: "Int8",
    caller: "callInt8",
    function: "passInt8(",
    args: [{ type: "Int8", parts: [{ name: "-2", offset: 0, size: 1, bits: intBits(-2, 1) }] }],
    returns: { type: "Int8", parts: [{ name: "-2", offset: 0, size: 1, bits: intBits(-2, 1) }] },
  },
  {
    label: "Int32",
    caller: "callInt32",
    function: "passInt32(",
    args: [{ type: "Int32", parts: [{ name: "-3", offset: 0, size: 4, bits: intBits(-3, 4) }] }],
    returns: { type: "Int32", parts: [{ name: "-3", offset: 0, size: 4, bits: intBits(-3, 4) }] },
  },
  { label: "Int16", caller: "callInt16", function: "passInt16(", args: [sizedInt("Int16", -4, 2)], returns: sizedInt("Int16", -4, 2) },
  { label: "Int64", caller: "callInt64", function: "passInt64(", args: [{ ...int(1), type: "Int64" }], returns: { ...int(1), type: "Int64" } },
  { label: "UInt", caller: "callUInt", function: "passUInt(", args: [uintMarker()], returns: uintMarker() },
  { label: "UInt8", caller: "callUInt8", function: "passUInt8(", args: [sizedInt("UInt8", 250, 1)], returns: sizedInt("UInt8", 250, 1) },
  { label: "Bool", caller: "callBool", function: "passBool(", args: [bool(true)], returns: bool(true) },
  { label: "Double", caller: "callDouble", function: "passDouble(", args: [double(1)], returns: double(1) },
  {
    label: "Float",
    caller: "callFloat",
    function: "passFloat(",
    args: [{ type: "Float", parts: [{ name: "2.5", offset: 0, size: 4, bits: floatBits(2.5, 4) }] }],
    returns: { type: "Float", parts: [{ name: "2.5", offset: 0, size: 4, bits: floatBits(2.5, 4) }] },
  },
  { label: "String", caller: "callString", function: "passString(", args: [string("frooky")], returns: string("frooky") },
  { label: "Character", caller: "callCharacter", function: "passCharacter(", args: [string("A", "Character")], returns: string("A", "Character") },
  {
    label: "Optional<Int>.some",
    caller: "callOptionalInt",
    function: "passOptionalInt(",
    args: [optionalInt(true)],
    returns: optionalInt(true),
  },
  {
    label: "Optional<Int>.none",
    caller: "callOptionalIntNone",
    function: "passOptionalInt(",
    args: [optionalInt(false)],
    returns: optionalInt(false),
  },
  {
    label: "Optional<Double>.some",
    caller: "callOptionalDouble",
    function: "passOptionalDouble(",
    args: [optionalDouble(true)],
    returns: optionalDouble(true),
  },
  {
    label: "Optional<Double>.none",
    caller: "callOptionalDoubleNone",
    function: "passOptionalDouble(",
    args: [optionalDouble(false)],
    returns: optionalDouble(false),
  },
  {
    label: "Optional<String>.some",
    caller: "callOptionalString",
    function: "passOptionalString(",
    args: [string("frooky", "String?")],
    returns: string("frooky", "String?"),
  },
  // nil of a String? is in bits a String doesn't use
  {
    label: "Optional<String>.none",
    caller: "callOptionalStringNone",
    function: "passOptionalString(",
    args: [unpredictable("String?")],
    returns: unpredictable("String?"),
  },
  {
    label: "Optional<class instance>.some",
    caller: "callOptionalBox",
    function: "passOptionalBox(",
    args: [reference("MastgBox?", 16, 1)],
    returns: reference("MastgBox?", 16, 1),
  },
  {
    label: "Optional<class instance>.none",
    caller: "callOptionalBoxNone",
    function: "passOptionalBox(",
    args: [{ type: "MastgBox?", parts: [{ name: "null", offset: 0, size: 8, bits: "0".repeat(16) }] }],
    returns: { type: "MastgBox?", parts: [{ name: "null", offset: 0, size: 8, bits: "0".repeat(16) }] },
  },
  {
    label: "Optional<Data>.some",
    caller: "callOptionalData",
    function: "passOptionalData(",
    args: [dataFrooky("Data?")],
    returns: dataFrooky("Data?"),
  },
  {
    label: "Optional<Data>.none",
    caller: "callOptionalDataNone",
    function: "passOptionalData(",
    args: [unpredictable("Data?")],
    returns: unpredictable("Data?"),
  },
  {
    label: "enum without payload",
    caller: "callColor",
    function: "passColor(",
    args: [{ type: "MastgColor", parts: [{ name: ".blue", offset: 0, size: 1, bits: "02" }] }],
    returns: { type: "MastgColor", parts: [{ name: ".blue", offset: 0, size: 1, bits: "02" }] },
  },
  { label: "enum with a Double payload", caller: "callPayloadRatio", function: "passPayload(", args: [payloadRatio()], returns: payloadRatio() },
  { label: "enum with an (Int, Int) payload", caller: "callPayloadPair", function: "passPayload(", args: [payloadPair()], returns: payloadPair() },
  { label: "tuple (Int, Double)", caller: "callTuple", function: "passTuple(", args: [tupleIntDouble()], returns: tupleIntDouble() },
  {
    label: "struct of 4 Ints",
    caller: "callFourInts",
    function: "passFourInts(",
    args: [ints("MastgFourInts", [1, 2, 3, 4])],
    returns: ints("MastgFourInts", [1, 2, 3, 4]),
  },
  {
    label: "struct of 5 Ints",
    caller: "callFiveInts",
    function: "passFiveInts(",
    args: [ints("MastgFiveInts", [1, 2, 3, 4, 5])],
    returns: ints("MastgFiveInts", [1, 2, 3, 4, 5]),
  },
  // an Array is a reference to its buffer, whose elements start after a 32-byte header
  { label: "Array<Int>", caller: "callArray", function: "passArray(", args: [reference("[Int]", 32, 1)], returns: reference("[Int]", 32, 1) },
  // a Set and a Dictionary are references to their storage, whose count follows the isa and reference counts
  { label: "Set<Int>", caller: "callSet", function: "passSet(", args: [storage("Set<Int>", 2)], returns: storage("Set<Int>", 2) },
  {
    label: "Dictionary<Int, Int>",
    caller: "callDictionary",
    function: "passDictionary(",
    args: [storage("[Int: Int]", 1)],
    returns: storage("[Int: Int]", 1),
  },
  // an instance of a class, whose stored properties start after its isa and reference counts
  { label: "class instance", caller: "callBox", function: "passBox(", args: [reference("MastgBox", 16, 1)], returns: reference("MastgBox", 16, 1) },
  // self of a class's instance method, a MastgBox with int(2)
  {
    label: "self of a class",
    caller: "callBoxEcho",
    type: "MASTestApp.MastgBox",
    function: "echo(",
    args: [int(1), { ...reference("MastgBox", 16, 2), type: "self: MastgBox" }],
    returns: int(1),
  },
  { label: "inout Int", caller: "callInout", function: "passInout(", args: [int(1)], returns: int(1) },
  { label: "inout Int, changed", caller: "callInoutIncrement", function: "passInoutIncrement(", args: [int(1)] },
  // the parts the calling convention merges into one register, as one part: the probe finds a part in a register's
  // low bytes
  { label: "struct of two Int32", caller: "callPair32", function: "passPair32(", args: [pair32()], returns: pair32() },
  { label: "struct of a Bool, an Int8 and a Float", caller: "callFlags", function: "passFlags(", args: [flags()], returns: flags() },
  { label: "struct in a struct", caller: "callLabeled", function: "passLabeled(", args: [labeled()], returns: labeled() },
  {
    label: "Optional<Int32>.some",
    caller: "callOptionalInt32",
    function: "passOptionalInt32(",
    args: [optionalInt32(true)],
    returns: optionalInt32(true),
  },
  {
    label: "Optional<Int32>.none",
    caller: "callOptionalInt32None",
    function: "passOptionalInt32(",
    args: [optionalInt32(false)],
    returns: optionalInt32(false),
  },
  {
    label: "Optional<struct>.some",
    caller: "callOptionalMixed",
    function: "passOptionalMixed(",
    args: [optionalMixed(true)],
    returns: optionalMixed(true),
  },
  {
    label: "Optional<struct>.none",
    caller: "callOptionalMixedNone",
    function: "passOptionalMixed(",
    args: [optionalMixed(false)],
    returns: optionalMixed(false),
  },
  // nil of an enum without payload is the first bit pattern its cases don't use: 3 for MastgColor
  {
    label: "Optional<enum>.some",
    caller: "callOptionalColor",
    function: "passOptionalColor(",
    args: [optionalColor("02")],
    returns: optionalColor("02"),
  },
  {
    label: "Optional<enum>.none",
    caller: "callOptionalColorNone",
    function: "passOptionalColor(",
    args: [optionalColor("03")],
    returns: optionalColor("03"),
  },
  { label: "Data", caller: "callData", function: "passData(", args: [dataFrooky()], returns: dataFrooky() },
  { label: "Date", caller: "callPassDate", function: "passDate(", args: [{ ...double(1), type: "Date" }], returns: { ...double(1), type: "Date" } },
  // a struct of Foundation that isn't @frozen: by address, its bytes private to Foundation
  { label: "URL", caller: "callPassURL", function: "passURL(", args: [unpredictable("URL")], returns: unpredictable("URL") },
  {
    label: "Array<String>",
    caller: "callStringArray",
    function: "passStringArray(",
    args: [storage("[String]", 2)],
    returns: storage("[String]", 2),
  },
  {
    label: "closure",
    caller: "callClosure",
    function: "passClosure(",
    args: [{ type: "(Int) -> Int", parts: [{ name: "function", offset: 0, code: true }] }],
    returns: { type: "Int", parts: [{ name: "42", offset: 0, size: 8, bits: "000000000000002a" }] },
  },
  {
    label: "generic parameter T = Int",
    caller: "callGeneric",
    function: "passGeneric<",
    args: [int(1), { type: "type metadata of T", parts: [{ name: "Swift.Int metadata", offset: 0, module: "libswiftCore.dylib", symbol: "$sSiN" }] }],
    returns: int(1),
  },
  {
    label: "generic parameter T: Hashable = Int",
    caller: "callHashable",
    function: "passHashable<",
    args: [
      int(1),
      { type: "type metadata of T", parts: [{ name: "Swift.Int metadata", offset: 0, module: "libswiftCore.dylib", symbol: "$sSiN" }] },
      {
        type: "witness table of T: Hashable",
        parts: [{ name: "Swift.Int: Swift.Hashable", offset: 0, module: "libswiftCore.dylib", symbol: "$sSiSHsWP" }],
      },
    ],
    returns: int(1),
  },
  {
    label: "generic parameter D: DataProtocol = Data",
    caller: "callDataProtocol",
    function: "passDataProtocol<",
    args: [
      dataFrooky(),
      { type: "type metadata of D", parts: [symbolPart("Foundation.Data metadata", 0, "Foundation.Data", "type metadata for Foundation.Data")] },
      {
        type: "witness table of D: DataProtocol",
        parts: [conformancePart("Foundation.Data: Foundation.DataProtocol", 0, "Foundation.Data", "Foundation.DataProtocol")],
      },
    ],
    returns: dataFrooky(),
  },
  {
    label: "existential any MastgShape",
    caller: "callExistential",
    function: "passExistential(",
    args: [shapeExistential()],
    returns: shapeExistential(),
  },
  {
    label: "existential of a class-only protocol, any MastgNamed",
    caller: "callClassExistential",
    function: "passClassExistential(",
    args: [namedExistential()],
    returns: namedExistential(),
  },
  { label: "throws, returning", caller: "callThrowingReturns", function: "passThrowing(", args: [int(1), bool(false)], returns: int(1) },
  // the error, in x21 on leave, is in registersOnLeave
  { label: "throws, throwing", caller: "callThrowingThrows", function: "passThrowing(", args: [int(1), bool(true)] },
  {
    label: "order (Int, Double, Int)",
    caller: "callIntDoubleInt",
    function: "passIntDoubleInt(",
    args: [int(1), double(1), int(2)],
    returns: int(2),
  },
  {
    label: "order (Double, Int, Int)",
    caller: "callDoubleIntInt",
    function: "passDoubleIntInt(",
    args: [double(1), int(1), int(2)],
    returns: int(2),
  },
  {
    label: "order (Bool, String, Double)",
    caller: "callBoolStringDouble",
    function: "passBoolStringDouble(",
    args: [bool(true), string("frooky"), double(1)],
    returns: double(1),
  },
  {
    label: "9 Ints",
    caller: "callNineInts",
    function: "passNineInts(",
    args: [1, 2, 3, 4, 5, 6, 7, 8, 9].map(int),
    returns: int(9),
  },
  {
    label: "9 Doubles",
    caller: "callNineDoubles",
    function: "passNineDoubles(",
    args: [1, 2, 3, 4, 5, 6, 7, 8, 9].map(double),
    returns: double(9),
  },
  {
    label: "7 Ints and a struct of 2 Ints",
    caller: "callSevenIntsAndPair",
    function: "passSevenIntsAndPair(",
    args: [...[1, 2, 3, 4, 5, 6, 7].map(int), ints("MastgTwoInts", [8, 9])],
    returns: int(9),
  },
];

// MastgPair32(a: -3, b: 7): both Int32 in one word
function pair32(): Value {
  return { type: "MastgPair32", parts: [{ name: "-3 and 7", offset: 0, size: 8, bits: intBits(7, 4) + intBits(-3, 4) }] };
}

// MastgFlags(on: true, level: -2, ratio: 2.5): the Bool and the Int8 in two bytes, the Float at 4
function flags(): Value {
  return {
    type: "MastgFlags",
    parts: [
      { name: "true and -2", offset: 0, size: 2, bits: intBits(-2, 1) + "01" },
      { name: "Float 2.5", offset: 4, size: 4, bits: floatBits(2.5, 4) },
    ],
  };
}

// MastgLabeled(mixed: MastgMixed(ratio: double(1), count: int(1)), name: "frooky")
function labeled(): Value {
  const name = string("frooky");
  return {
    type: "MastgLabeled",
    parts: [
      ...tupleIntDouble()
        .parts.reverse()
        .map((part, i) => ({ ...part, offset: 8 * i })),
      ...name.parts.map((part) => ({ ...part, offset: part.offset + 16 })),
    ],
  };
}

// Int32? of -3, or nil: the value in 4 bytes, then the tag byte, both in one word
function optionalInt32(some: boolean): Value {
  return {
    type: "Int32?",
    parts: [{ name: some ? "-3, tag .some" : "0, tag .none", offset: 0, size: 5, bits: some ? "00" + intBits(-3, 4) : "0100000000" }],
  };
}

// MastgMixed? of double(1) and int(1), or nil: the struct's 16 bytes, then the tag byte
function optionalMixed(some: boolean): Value {
  const tag: Part = { name: some ? "tag .some" : "tag .none", offset: 16, size: 1, bits: some ? "00" : "01" };
  return { type: "MastgMixed?", parts: some ? [...labeled().parts.slice(0, 2), tag] : [tag] };
}

function optionalColor(bits: string): Value {
  return { type: "MastgColor?", parts: [{ name: bits === "03" ? "nil" : ".blue", offset: 0, size: 1, bits }] };
}

function uintMarker(): Value {
  return { type: "UInt", parts: [{ name: "UInt 0x8A0A0A0A0A0A0A01", offset: 0, size: 8, bits: "8a0a0a0a0a0a0a01" }] };
}

// An Optional of a type without bits to spare for nil: the value, or zeros for nil, then a tag byte, 1 for nil
function taggedOptional(type: string, value: Part | undefined): Value {
  return {
    type,
    parts: [
      value ?? { name: "no value", offset: 0, size: 8, bits: "0".repeat(16) },
      { name: value ? "tag .some" : "tag .none", offset: 8, size: 1, bits: value ? "00" : "01" },
    ],
  };
}

function optionalInt(some: boolean): Value {
  return taggedOptional("Int?", some ? { name: "Int 1", offset: 0, size: 8, bits: intMarker(1) } : undefined);
}

function optionalDouble(some: boolean): Value {
  return taggedOptional("Double?", some ? { name: "Double 1.5", offset: 0, size: 8, bits: floatBits(doubleMarker(1), 8) } : undefined);
}

function symbolPart(name: string, offset: number, inModuleOf: string, demangled: string): Part {
  return { name, offset, inModuleOf, demangled };
}

// the witness table of `type`'s conformance to `protocol`, e.g. `Foundation.Data` and `Foundation.DataProtocol`
function conformancePart(name: string, offset: number, type: string, protocol: string): Part {
  return { name, offset, conformance: { type, protocol } };
}

// An existential of a protocol: a 3-word buffer that holds a value of up to 3 words, the type metadata of the value's
// type, then a witness table per protocol
function shapeExistential(): Value {
  return {
    type: "any MastgShape",
    parts: [
      { name: "MastgSquare side Int 1", offset: 0, size: 8, bits: intMarker(1) },
      symbolPart("MastgSquare metadata", 24, "MASTestApp.MastgSquare", "type metadata for MASTestApp.MastgSquare"),
      conformancePart("MastgSquare: MastgShape", 32, "MASTestApp.MastgSquare", "MASTestApp.MastgShape"),
    ],
  };
}

// An existential of a class-only protocol: the reference, then a witness table per protocol
function namedExistential(): Value {
  return {
    type: "any MastgNamed",
    parts: [
      { name: "reference to a MastgBox with Int 2 at 16", offset: 0, objectOffset: 16, objectBits: intMarker(2) },
      conformancePart("MastgBox: MastgNamed", 8, "MASTestApp.MastgBox", "MASTestApp.MastgNamed"),
    ],
  };
}

// MastgPayload: the payload, then a tag byte after the largest payload, (Int, Int): 0 .number, 1 .ratio, 2 .pair
function payloadRatio(): Value {
  return {
    type: "MastgPayload",
    parts: [
      { name: "Double 1.5", offset: 0, size: 8, bits: floatBits(doubleMarker(1), 8) },
      { name: "tag .ratio", offset: 16, size: 1, bits: "01" },
    ],
  };
}

function payloadPair(): Value {
  return {
    type: "MastgPayload",
    parts: [
      { name: "Int 1", offset: 0, size: 8, bits: intMarker(1) },
      { name: "Int 2", offset: 8, size: 8, bits: intMarker(2) },
      { name: "tag .pair", offset: 16, size: 1, bits: "02" },
    ],
  };
}

function tupleIntDouble(): Value {
  return {
    type: "(Int, Double)",
    parts: [
      { name: "Int 1", offset: 0, size: 8, bits: intMarker(1) },
      { name: "Double 1.5", offset: 8, size: 8, bits: floatBits(doubleMarker(1), 8) },
    ],
  };
}

function reference(type: string, objectOffset: number, k: number): Value {
  return { type, parts: [{ name: `reference to an object with Int ${k} at ${objectOffset}`, offset: 0, objectOffset, objectBits: intMarker(k) }] };
}

function storage(type: string, count: number): Value {
  const objectBits = count.toString(16).padStart(16, "0");
  return { type, parts: [{ name: `reference to a storage with the count ${count} at 16`, offset: 0, objectOffset: 16, objectBits }] };
}

// A word the probe looks for parts in: a register, a stack slot or, for `float`, the low bytes of a SIMD register
type Word = { location: string; value: NativePointer; float?: { d: string; s: string } };

const ENTRY_X_REGISTERS = ["x0", "x1", "x2", "x3", "x4", "x5", "x6", "x7", "x8", "x20", "x21"];
const LEAVE_X_REGISTERS = ["x0", "x1", "x2", "x3", "x4", "x5", "x6", "x7", "x21"];
const V_REGISTERS = [0, 1, 2, 3, 4, 5, 6, 7];
// the stack words on entry it looks at, from sp: the arguments that don't fit into registers
const STACK_WORDS = 16;

function wordsOf(context: Arm64CpuContext, xRegisters: string[], withStack: boolean): Word[] {
  const registers = context as unknown as Record<string, NativePointer | ArrayBuffer>;
  const words: Word[] = xRegisters.map((name) => ({ location: name, value: registers[name] as NativePointer }));
  for (const i of V_REGISTERS) {
    const bytes = new Uint8Array(registers[`q${i}`] as ArrayBuffer);
    words.push({ location: `v${i}`, value: NULL, float: { d: hexOf(bytes.slice(0, 8)), s: hexOf(bytes.slice(0, 4)) } });
  }
  if (withStack) {
    for (let i = 0; i < STACK_WORDS; i++) {
      try {
        words.push({ location: `sp+0x${(8 * i).toString(16)}`, value: context.sp.add(8 * i).readPointer() });
      } catch {
        break;
      }
    }
  }
  return words;
}

function wordHex(value: NativePointer): string {
  return value.toString(16).padStart(16, "0");
}

const symbolAddresses = new Map<string, NativePointer | null>();

function symbolAddress(module: string, symbol: string): NativePointer | null {
  const key = `${module}!${symbol}`;
  if (!symbolAddresses.has(key)) symbolAddresses.set(key, Process.findModuleByName(module)?.findExportByName(symbol) ?? null);
  return symbolAddresses.get(key)!;
}

function conformanceAddress(type: string, protocol: string): NativePointer | null {
  const key = `${type} : ${protocol}`;
  if (!symbolAddresses.has(key)) symbolAddresses.set(key, witnessTable(type, protocol));
  return symbolAddresses.get(key)!;
}

function demangledSymbolAddress(inModuleOf: string, demangled: string): NativePointer | null {
  const key = `${inModuleOf}!${demangled}`;
  if (!symbolAddresses.has(key)) symbolAddresses.set(key, findSymbol(moduleOfType(inModuleOf), mangledIdentifier(inModuleOf), demangled));
  return symbolAddresses.get(key)!;
}

function isCode(address: NativePointer): boolean {
  try {
    return Process.findRangeByAddress(address)?.protection.includes("x") ?? false;
  } catch {
    return false;
  }
}

function readsAs(address: NativePointer, bits: string): boolean {
  try {
    return hexOf(new Uint8Array(address.readByteArray(bits.length / 2)!)) === bits;
  } catch {
    return false;
  }
}

// Whether a pointer-sized word holds `part`, for a part that isn't `bits`
function pointerHolds(value: NativePointer, part: Part): boolean {
  if ("objectBits" in part) return !value.isNull() && readsAs(value.add(part.objectOffset), part.objectBits);
  if ("code" in part) return !value.isNull() && isCode(value);
  // a symbol that isn't found matches no word, not one that holds 0
  const address =
    "symbol" in part
      ? symbolAddress(part.module, part.symbol)
      : "demangled" in part
        ? demangledSymbolAddress(part.inModuleOf, part.demangled)
        : "conformance" in part
          ? conformanceAddress(part.conformance.type, part.conformance.protocol)
          : null;
  if (address) return value.equals(address);
  return false;
}

// Where a word holds the part directly, e.g. `x0`, `d0` or `sp+0x8`
function directLocation(word: Word, part: Part): string | undefined {
  if ("bits" in part) {
    if (word.float) {
      if (part.size === 8 && word.float.d === part.bits) return word.location.replace("v", "d");
      if (part.size === 4 && word.float.s === part.bits) return word.location.replace("v", "s");
      return undefined;
    }
    return wordHex(word.value).slice(16 - 2 * part.size) === part.bits ? word.location : undefined;
  }
  return !word.float && pointerHolds(word.value, part) ? word.location : undefined;
}

// Whether the part is at its offset in the memory at `address`
function holdsAt(address: NativePointer, part: Part): boolean {
  if (address.isNull()) return false;
  const at = address.add(part.offset);
  if ("bits" in part) return readsAs(at, part.bits);
  try {
    return pointerHolds(at.readPointer(), part);
  } catch {
    return false;
  }
}

type Located = {
  type: string;
  // where each part is directly: registers or stack words, several if several hold the same bits, e.g. an argument
  // register and a copy the caller left in a scratch register or its stack frame
  parts: { part: string; in: string[] }[];
  // the words that hold the address of the whole value
  byAddress: string[];
  // e.g. `x0, x1`, `d0` or `address in x8`
  summary: string;
};

function locate(value: Value, words: Word[], addressWords: Word[]): Located {
  const parts = value.parts.map((part) => ({
    part: part.name,
    in: words.map((word) => directLocation(word, part)).filter((location): location is string => location !== undefined),
  }));
  const byAddress =
    value.parts.length === 0
      ? []
      : addressWords.filter((word) => !word.float && value.parts.every((part) => holdsAt(word.value, part))).map((word) => word.location);
  // in a register: a part found only in stack words can be a copy in the caller's frame, e.g. of a struct whose address
  // is in x0
  const inRegisters = parts.every((part) => part.in.some((location) => !location.startsWith("sp")));
  const summary =
    value.parts.length === 0
      ? "see the registers"
      : !inRegisters && byAddress.length > 0
        ? `address in ${byAddress.join(" or ")}`
        : parts.map((part) => (part.in.length > 0 ? part.in.join("|") : "?")).join(", ");
  return { type: value.type, parts, byAddress, summary };
}

function xRegistersOf(context: Arm64CpuContext, xRegisters: string[]): Record<string, NativePointer> {
  const registers = context as unknown as Record<string, NativePointer>;
  return Object.fromEntries(xRegisters.map((name) => [name, registers[name]]));
}

function rawRegisters(context: Arm64CpuContext, xRegisters: string[]): Record<string, string | number> {
  const registers = context as unknown as Record<string, NativePointer | number>;
  return Object.fromEntries([
    ...xRegisters.map((name) => [name, registers[name].toString()]),
    ...V_REGISTERS.map((i) => [`d${i}`, registers[`d${i}`]]),
  ]);
}

export type CatalogReport = {
  label: string;
  caller: string;
  // whether the app's function got its values back unchanged
  ok: boolean;
  result?: number;
  error?: string;
  function?: string;
  arguments?: Located[];
  returnValue?: Located;
  registersOnEntry?: Record<string, string | number>;
  registersOnLeave?: Record<string, string | number>;
  // what the x registers that point into a module point to, e.g. type metadata or a witness table
  pointersOnEntry?: Record<string, string>;
  pointersOnLeave?: Record<string, string>;
};

// Hooks the entry's function, calls the app's caller once and locates the values of the first call on this thread
export function catalogProbe(entry: CatalogEntry): CatalogReport {
  const { label, caller: callerName } = entry;
  const caller = appCaller(CATALOG_TYPE, callerName);
  const type = entry.type ?? CATALOG_TYPE;
  // the type's name, which a mangled name has in full; a function's name can have words of the type's replaced
  const functions = findFunctions(moduleOfType(type), mangledIdentifier(type), `${type}.${entry.function}`);
  if (functions.length === 0) throw new Error(`No function ${type}.${entry.function}...) in the target app`);
  const threadId = Process.getCurrentThreadId();
  let seen:
    | Pick<CatalogReport, "function" | "arguments" | "returnValue" | "registersOnEntry" | "registersOnLeave" | "pointersOnEntry" | "pointersOnLeave">
    | undefined;
  const listeners = functions.map((fn) =>
    Interceptor.attach(fn.address, {
      onEnter() {
        if (this.threadId !== threadId || seen) return;
        const context = this.context as Arm64CpuContext;
        const words = wordsOf(context, ENTRY_X_REGISTERS, true);
        seen = {
          function: fn.demangled,
          arguments: entry.args.map((value) => locate(value, words, words)),
          registersOnEntry: { ...rawRegisters(context, ENTRY_X_REGISTERS), sp: context.sp.toString() },
          pointersOnEntry: pointerNames(xRegistersOf(context, ENTRY_X_REGISTERS)),
        };
        this.probed = true;
        this.x8OfEntry = context.x8;
      },
      onLeave() {
        if (!this.probed || !seen) return;
        const context = this.context as Arm64CpuContext;
        if (entry.returns) {
          const x8OfEntry: Word = { location: "x8 of entry", value: this.x8OfEntry as NativePointer };
          seen.returnValue = locate(entry.returns, wordsOf(context, LEAVE_X_REGISTERS, false), [x8OfEntry]);
        }
        seen.registersOnLeave = rawRegisters(context, LEAVE_X_REGISTERS);
        seen.pointersOnLeave = pointerNames(xRegistersOf(context, LEAVE_X_REGISTERS));
      },
    }),
  );
  Interceptor.flush();
  let result: number;
  try {
    result = caller();
  } finally {
    listeners.forEach((listener) => listener.detach());
    Interceptor.flush();
  }
  if (!seen) return { label, caller: callerName, ok: false, result, error: `${functions[0].demangled} wasn't called` };
  return { label, caller: callerName, ok: result === 1, result, ...seen };
}
