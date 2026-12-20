import { Metadata, MetadataKind, readString, readValue, typeName, ValueInstance } from "frida-swift-bridge/abi";

// Reads a Swift value from its address, either as `readValue()` of the bridge does or as one of the classes below, which
// keep no reference to the address.
export type MemoryReader = (address: NativePointer) => unknown;

const DATA_REPRESENTATION = { inline: 0, slice: 1, large: 2 };
const INLINE_DATA_CAPACITY = 14;
const DATA_STORAGE_MASK = ptr("0x3fffffffffffffff");

// The bytes of a `Foundation.Data`. Its layout is part of the ABI, as apps inline the functions that read it:
// https://github.com/swiftlang/swift-foundation/tree/main/Sources/FoundationEssentials/Data
export class SwiftData {
  private start = NULL;
  private length = 0;

  constructor(address: NativePointer) {
    const representation = address.add(15).readU8() >> 6;
    if (representation === DATA_REPRESENTATION.inline) {
      this.length = address.add(INLINE_DATA_CAPACITY).readU8();
      this.start = Memory.dup(address, INLINE_DATA_CAPACITY);
    } else if (representation === DATA_REPRESENTATION.slice) {
      this.setSlice(address, address.readS32(), address.add(4).readS32());
    } else if (representation === DATA_REPRESENTATION.large) {
      const range = address.readPointer();
      this.setSlice(address, range.add(0x10).readS64().toNumber(), range.add(0x18).readS64().toNumber());
    }
  }

  private setSlice(address: NativePointer, lowerBound: number, upperBound: number): void {
    const storage = address.add(8).readPointer().and(DATA_STORAGE_MASK);
    const offset = storage.add(0x28).readS64().toNumber();
    this.start = storage
      .add(0x10)
      .readPointer()
      .add(lowerBound - offset);
    this.length = upperBound - lowerBound;
  }

  bytes(maxLength: number): [bytes: Uint8Array, truncated: boolean] {
    const readLength = Math.min(this.length, maxLength);
    const bytes = readLength > 0 ? this.start.readByteArray(readLength) : null;
    return [bytes === null ? new Uint8Array(0) : new Uint8Array(bytes), this.length > readLength];
  }
}

const ARRAY_TYPES = new Set(["Swift.Array", "Swift.ContiguousArray"]);
// The other bits of the word of an array are flags.
const ARRAY_STORAGE_MASK = ptr("0x0ffffffffffffff8");
const ARRAY_IS_OBJC_BIT = ptr("0x4000000000000000");
const ARRAY_COUNT_OFFSET = 0x10;
const ARRAY_FIRST_ELEMENT_OFFSET = 0x20;

type ElementLayout = { type: string; offset: number; stride: number; read: MemoryReader };

// The elements of a `Swift.Array`, read on demand: `$container()` of the bridge reads all of them, also a million bytes.
export class SwiftArray {
  // The `NSArray` behind an array that Objective-C code made.
  readonly objcArray?: NativePointer;
  readonly count: number = 0;
  private readonly storage: NativePointer;

  constructor(
    address: NativePointer,
    private readonly element: ElementLayout,
  ) {
    const word = address.readPointer();
    this.storage = word.and(ARRAY_STORAGE_MASK);
    if (word.and(ARRAY_IS_OBJC_BIT).isNull()) this.count = this.storage.add(ARRAY_COUNT_OFFSET).readS64().toNumber();
    else this.objcArray = this.storage;
  }

  get elementType(): string {
    return this.element.type;
  }

  elements(maxItems: number): unknown[] {
    const { offset, stride, read } = this.element;
    const first = this.storage.add(offset);
    const elements: unknown[] = [];
    for (let i = 0; i < Math.min(this.count, maxItems); i++) elements.push(read(first.add(i * stride)));
    return elements;
  }
}

const firstTypeArgument = (metadata: Metadata) => new Metadata(metadata.genericArguments.readPointer());

function elementLayoutOf(element: Metadata): ElementLayout {
  const { stride, alignment } = element.typeLayout;
  const offset = Math.ceil(ARRAY_FIRST_ELEMENT_OFFSET / alignment) * alignment;
  return { type: typeName(element), offset, stride, read: plainReaderOf(element) ?? bridgeReaderOf(element) };
}

function bridgeReaderOf(metadata: Metadata): MemoryReader {
  const isCollection = metadata.kind === MetadataKind.Struct && /^Swift\.(Set|Dictionary)$/.test(metadata.description.fullTypeName ?? "");
  return (address) => (isCollection ? ValueInstance.borrow(metadata, address).container() : readValue(metadata, address));
}

const PLAIN_READERS: Record<string, MemoryReader> = {
  "Swift.Int": (p) => p.readS64(),
  "Swift.Int64": (p) => p.readS64(),
  "Swift.UInt": (p) => p.readU64(),
  "Swift.UInt64": (p) => p.readU64(),
  "Swift.Int32": (p) => p.readS32(),
  "Swift.UInt32": (p) => p.readU32(),
  "Swift.Int16": (p) => p.readS16(),
  "Swift.UInt16": (p) => p.readU16(),
  "Swift.Int8": (p) => p.readS8(),
  "Swift.UInt8": (p) => p.readU8(),
  "Swift.Bool": (p) => (p.readU8() & 1) !== 0,
  "Swift.Double": (p) => p.readDouble(),
  "Swift.Float": (p) => p.readFloat(),
  "Swift.String": (p) => readString(p),
  "Foundation.Data": (p) => new SwiftData(p),
};

// The values that take the place of `nil` in a type with bit patterns to spare; the others have a byte behind them.
const NIL_TESTS: Record<string, (address: NativePointer) => boolean> = {
  "Swift.Bool": (p) => p.readU8() === 2,
  "Swift.String": (p) => p.add(8).readPointer().isNull(),
  "Foundation.Data": (p) => p.add(15).readU8() >> 4 === 0xf,
  "Swift.Array": (p) => p.readPointer().isNull(),
  "Swift.ContiguousArray": (p) => p.readPointer().isNull(),
};

const plainReaders = new Map<string, MemoryReader | undefined>();

// Undefined for a type that needs the bridge.
export function plainReaderOf(metadata: Metadata): MemoryReader | undefined {
  const key = metadata.handle.toString();
  if (!plainReaders.has(key)) plainReaders.set(key, createPlainReader(metadata));
  return plainReaders.get(key);
}

function createPlainReader(metadata: Metadata): MemoryReader | undefined {
  if (metadata.kind === MetadataKind.Optional) return optionalReaderOf(firstTypeArgument(metadata));
  if (metadata.kind !== MetadataKind.Struct) return undefined;
  const name = metadata.description.fullTypeName ?? "";
  if (!ARRAY_TYPES.has(name)) return PLAIN_READERS[name];
  const element = elementLayoutOf(firstTypeArgument(metadata));
  return (address) => new SwiftArray(address, element);
}

function optionalReaderOf(payload: Metadata): MemoryReader | undefined {
  if (payload.kind === MetadataKind.Optional) return undefined;
  const read = plainReaderOf(payload);
  if (!read) return undefined;
  const { size } = payload.typeLayout;
  const isNil = NIL_TESTS[payload.description.fullTypeName ?? ""] ?? ((address) => (address.add(size).readU8() & 1) !== 0);
  return (address) => {
    if (isNil(address)) return null;
    const value = read(address);
    // The bridge gives `nil` as "none" for some types, so a text needs its case too.
    return typeof value === "string" ? { some: value } : value;
  };
}
