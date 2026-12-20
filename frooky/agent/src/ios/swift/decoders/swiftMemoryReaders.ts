import {
  enumerateFields,
  enumerateInstanceFields,
  enumerateTupleElements,
  enumTag,
  fieldTypeIn,
  Metadata,
  MetadataKind,
  projectEnumData,
  readString,
  readValue,
  typeName,
} from "frida-swift-bridge/abi";
import { typeBridgesToObjc } from "./swiftBridging";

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
// The other bits of the word of a collection are flags.
const STORAGE_MASK = ptr("0x0ffffffffffffff8");
const IS_OBJC_BIT = ptr("0x4000000000000000");
const ARRAY_COUNT_OFFSET = 0x10;
const ARRAY_FIRST_ELEMENT_OFFSET = 0x20;

type ElementLayout = { type: string; alignment: number; stride: number; read: MemoryReader };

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
    this.storage = word.and(STORAGE_MASK);
    if (word.and(IS_OBJC_BIT).isNull()) this.count = this.storage.add(ARRAY_COUNT_OFFSET).readS64().toNumber();
    else this.objcArray = this.storage;
  }

  get elementType(): string {
    return this.element.type;
  }

  elements(maxItems: number): unknown[] {
    const { alignment, stride, read } = this.element;
    const first = this.storage.add(Math.ceil(ARRAY_FIRST_ELEMENT_OFFSET / alignment) * alignment);
    const elements: unknown[] = [];
    for (let i = 0; i < Math.min(this.count, maxItems); i++) elements.push(read(first.add(i * stride)));
    return elements;
  }
}

const HASH_TABLE_COUNT_OFFSET = 0x10;
const HASH_TABLE_SCALE_OFFSET = 0x20;
const HASH_TABLE_KEYS_OFFSET = 0x30;
const HASH_TABLE_VALUES_OFFSET = 0x38;

// The elements of a `Swift.Set` or the entries of a `Swift.Dictionary`, read on demand, in the order of Swift:
// https://github.com/swiftlang/swift/blob/main/stdlib/public/core/HashTable.swift
export class SwiftHashTable {
  // The `NSSet` or `NSDictionary` behind a collection that Objective-C code made.
  readonly objcCollection?: NativePointer;
  readonly count: number = 0;
  private readonly storage: NativePointer;

  constructor(
    address: NativePointer,
    private readonly key: ElementLayout,
    private readonly value?: ElementLayout,
  ) {
    const word = address.readPointer();
    this.storage = word.and(STORAGE_MASK);
    if (word.and(IS_OBJC_BIT).isNull()) this.count = this.storage.add(HASH_TABLE_COUNT_OFFSET).readS64().toNumber();
    else this.objcCollection = this.storage;
  }

  get keyType(): string {
    return this.key.type;
  }

  // Undefined for a set.
  get valueType(): string | undefined {
    return this.value?.type;
  }

  entries(maxItems: number): [key: unknown, value: unknown][] {
    const { storage, key, value } = this;
    const limit = Math.min(this.count, maxItems);
    const entries: [unknown, unknown][] = [];
    if (limit === 0) return entries;
    const keys = storage.add(HASH_TABLE_KEYS_OFFSET).readPointer();
    const values = value && storage.add(HASH_TABLE_VALUES_OFFSET).readPointer();
    // One bit for each bucket, behind the pointers.
    const bitmap = storage.add(value ? 0x40 : 0x38);
    const bucketCount = 2 ** storage.add(HASH_TABLE_SCALE_OFFSET).readS8();
    for (let first = 0; first < bucketCount && entries.length < limit; first += 32) {
      const bits = bitmap.add(first / 8).readU32();
      for (let bit = 0; bit < 32 && entries.length < limit; bit++) {
        if (((bits >>> bit) & 1) === 0) continue;
        const bucket = first + bit;
        entries.push([key.read(keys.add(bucket * key.stride)), value && value.read(values!.add(bucket * value.stride))]);
      }
    }
    return entries;
  }
}

const typeArgument = (metadata: Metadata, index: number) => new Metadata(metadata.genericArguments.add(index * Process.pointerSize).readPointer());

function elementLayoutOf(element: Metadata): ElementLayout {
  const { stride, alignment } = element.typeLayout;
  return { type: typeName(element), alignment, stride, read: plainReaderOf(element) ?? ((address) => readValue(element, address)) };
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
  "Swift.Character": (p) => readString(p),
  "Foundation.Date": (p) => p.readDouble(),
  "Foundation.Data": (p) => new SwiftData(p),
};

// The values that take the place of `nil` in a type with bit patterns to spare; the others have a byte behind them.
const isNullPointer = (p: NativePointer) => p.readPointer().isNull();
const NIL_TESTS: Record<string, (address: NativePointer) => boolean> = {
  "Swift.Bool": (p) => p.readU8() === 2,
  "Swift.String": (p) => p.add(8).readPointer().isNull(),
  "Swift.Character": (p) => p.add(8).readPointer().isNull(),
  "Foundation.Data": (p) => p.add(15).readU8() >> 4 === 0xf,
  "Swift.Array": isNullPointer,
  "Swift.ContiguousArray": isNullPointer,
  "Swift.Set": isNullPointer,
  "Swift.Dictionary": isNullPointer,
};

const plainReaders = new Map<string, MemoryReader | undefined>();

// Undefined for a type that needs the bridge.
export function plainReaderOf(metadata: Metadata): MemoryReader | undefined {
  const key = metadata.handle.toString();
  if (!plainReaders.has(key)) {
    // A struct can hold an array of itself, whose elements are left to the bridge.
    plainReaders.set(key, undefined);
    plainReaders.set(key, createPlainReader(metadata));
  }
  return plainReaders.get(key);
}

function createPlainReader(metadata: Metadata): MemoryReader | undefined {
  switch (metadata.kind) {
    case MetadataKind.Optional:
      return optionalReaderOf(typeArgument(metadata, 0));
    case MetadataKind.Class:
    case MetadataKind.ObjCClassWrapper:
      return (address) => {
        const object = address.readPointer();
        return object.isNull() ? null : object;
      };
    case MetadataKind.Tuple:
      return tupleReaderOf(metadata);
    case MetadataKind.Enum:
      return typeBridgesToObjc(typeName(metadata)) ? undefined : enumReaderOf(metadata);
    case MetadataKind.Struct:
      return structReaderOf(metadata);
    default:
      return undefined;
  }
}

function structReaderOf(metadata: Metadata): MemoryReader | undefined {
  const name = metadata.description.fullTypeName ?? "";
  if (PLAIN_READERS[name]) return PLAIN_READERS[name];
  if (ARRAY_TYPES.has(name)) {
    const element = elementLayoutOf(typeArgument(metadata, 0));
    return (address) => new SwiftArray(address, element);
  }
  if (name === "Swift.Set" || name === "Swift.Dictionary") {
    const key = elementLayoutOf(typeArgument(metadata, 0));
    const value = name === "Swift.Dictionary" ? elementLayoutOf(typeArgument(metadata, 1)) : undefined;
    return (address) => new SwiftHashTable(address, key, value);
  }
  if (typeBridgesToObjc(typeName(metadata))) return undefined;

  const fields: { name: string; offset: number; read: MemoryReader }[] = [];
  for (const { name, type, address, storage } of enumerateInstanceFields(metadata, NULL)) {
    const read = type && !storage && plainReaderOf(type);
    if (!read) return undefined;
    fields.push({ name, offset: address.toInt32(), read });
  }
  if (fields.length === 0) return undefined;
  return (address) => {
    const value: Record<string, unknown> = {};
    for (const { name, offset, read } of fields) value[name] = read(address.add(offset));
    return value;
  };
}

function tupleReaderOf(metadata: Metadata): MemoryReader | undefined {
  const elements: { offset: number; read: MemoryReader }[] = [];
  for (const { type, offset } of enumerateTupleElements(metadata)) {
    const read = plainReaderOf(type);
    if (!read) return undefined;
    elements.push({ offset, read });
  }
  return elements.length === 0 ? undefined : (address) => elements.map(({ offset, read }) => read(address.add(offset)));
}

function enumReaderOf(metadata: Metadata): MemoryReader | undefined {
  const cases: { name: string; readPayload?: MemoryReader }[] = [];
  let onlyPayload: Metadata | null = null;
  let payloadCount = 0;
  for (const field of enumerateFields(metadata.description)) {
    if (field.mangledTypeName === null) {
      cases.push({ name: field.name });
      continue;
    }
    const payload = field.isIndirectCase ? null : fieldTypeIn(metadata, field);
    const readPayload = payload && plainReaderOf(payload);
    if (!readPayload) return undefined;
    cases.push({ name: field.name, readPayload });
    onlyPayload = payload;
    payloadCount++;
  }
  const { size, stride } = metadata.typeLayout;
  if (payloadCount === 0) return size === 1 ? (address) => cases[address.readU8()].name : undefined;

  const tagOf =
    payloadCount === 1 && cases.length > 1
      ? (address: NativePointer) => onlyPayload!.valueWitnesses.getEnumTagSinglePayload(address, cases.length - 1)
      : (address: NativePointer) => enumTag(metadata, address);
  return (address) => {
    const { name, readPayload } = cases[tagOf(address)];
    if (!readPayload) return name;
    // The tag can be in spare bits of the payload, which this clears.
    const payload = Memory.dup(address, stride);
    projectEnumData(metadata, payload);
    return { [name]: readPayload(payload) };
  };
}

function nilTestOf(payload: Metadata): (address: NativePointer) => boolean {
  if (payload.kind === MetadataKind.Class || payload.kind === MetadataKind.ObjCClassWrapper) return isNullPointer;
  const name = payload.kind === MetadataKind.Struct ? (payload.description.fullTypeName ?? "") : "";
  if (NIL_TESTS[name]) return NIL_TESTS[name];
  if (!PLAIN_READERS[name]) return (address) => payload.valueWitnesses.getEnumTagSinglePayload(address, 1) !== 0;
  const { size } = payload.typeLayout;
  return (address) => (address.add(size).readU8() & 1) !== 0;
}

function optionalReaderOf(payload: Metadata): MemoryReader | undefined {
  if (payload.kind === MetadataKind.Optional) return undefined;
  const read = plainReaderOf(payload);
  if (!read) return undefined;
  const isNil = nilTestOf(payload);
  return (address) => {
    if (isNil(address)) return null;
    const value = read(address);
    // The bridge gives `nil` as "none" and other values as `{ some: ... }` for some types, so a text or the fields of a
    // struct need their case too.
    return typeof value === "string" || isFieldObject(value) ? { some: value } : value;
  };
}

function isFieldObject(value: unknown): boolean {
  return value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
}
