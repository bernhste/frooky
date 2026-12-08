import ObjC from "frida-objc-bridge";
import type { SwiftValue } from "../swiftArgLocator";
import { Decoder } from "../../../shared/decoders/baseDecoder";
import { decodeBitmask, decodeConstant } from "../../../shared/decoders/constantNames";
import { Decodable } from "../../../shared/decoders/decodable";
import { DecodedValue } from "../../../shared/decoders/decodedValue";
import { childSettings, expansionLimit } from "../../../shared/decoders/recursiveDecoder";
import { DecoderSettings } from "../../../shared/frookySettings";
import { addEntry, base64ReadLimit, bytesToString, decodeBase64Value, toHex, trimIncompleteUtf8Tail } from "../../../shared/utils";
import { decodeObject, nsDataBytes, nsStringValue } from "../../objc/decoders/objcObjectDecoder";
import { enumTag, isNilByWitness, metadataOfTypeName, projectEnumPayload } from "../swiftRuntimeTypes";
import { SwiftLayout } from "../swiftTypeLayout";
import { bridgedObject } from "./swiftBridging";

// Swift.String 64-bit layout (stdlib/public/core/StringObject.swift): two words, flags in byte 15 (top byte of word 2).
// Small (bit 5): <=15 UTF-8 bytes inline, count in low nibble of byte 15. Bridged (bit 6): NSString* in word 2.
// Native large: count in low 48 bits of word 1; word 2 points to storage whose UTF-8 bytes follow a 32-byte header.
const SMALL_FLAG_BYTE = 0x20;
const BRIDGED_FLAG_BYTE = 0x40;
const FOREIGN_FLAG_BYTE = 0x10;
const ADDRESS_MASK_PTR = ptr("0x0fffffffffffffff");
const COUNT_MASK_U64 = uint64("0x0000ffffffffffff");
const NATIVE_HEADER_SIZE = 32;

function readSwiftStringBytes(
  handle: NativePointer,
  maxItems: number,
): { bytes: Uint8Array; truncated: boolean } | { bridged: ObjC.Object } | { foreign: true } {
  const topByte = handle.add(15).readU8();

  if (topByte & SMALL_FLAG_BYTE) {
    const count = topByte & 0x0f;
    const readLength = Math.min(count, maxItems);
    const raw = readLength > 0 ? handle.readByteArray(readLength) : null;
    const bytes = raw === null ? new Uint8Array(0) : new Uint8Array(raw);
    return { bytes, truncated: count > readLength };
  }

  const address = handle.add(8).readPointer().and(ADDRESS_MASK_PTR);
  if (topByte & BRIDGED_FLAG_BYTE) return { bridged: new ObjC.Object(address) };
  if (topByte & FOREIGN_FLAG_BYTE) return { foreign: true };

  const count = handle.readU64().and(COUNT_MASK_U64).toNumber();
  const readLength = Math.min(count, maxItems);
  const raw = readLength > 0 ? address.add(NATIVE_HEADER_SIZE).readByteArray(readLength) : null;
  const bytes = raw === null ? new Uint8Array(0) : new Uint8Array(raw);
  return { bytes, truncated: count > readLength };
}

export function readSwiftString(handle: NativePointer, maxItems: number): string {
  const result = readSwiftStringBytes(handle, maxItems);
  if ("bridged" in result) return nsStringValue(result.bridged, maxItems);
  if ("foreign" in result) return "[foreign Swift string not decoded]";
  // Trim an incomplete trailing multi-byte sequence so UTF-8 decoding doesn't fall back to ASCII.
  return result.truncated ? bytesToString(trimIncompleteUtf8Tail(result.bytes)) + "..." : bytesToString(result.bytes);
}

type PrimitiveReader = (handle: NativePointer) => number | boolean | string;

// Keep 64-bit integers as decimal strings to avoid JS 53-bit precision loss.
export const SWIFT_PRIMITIVE_READERS: Record<string, PrimitiveReader> = {
  "Swift.Int": (p) => p.readS64().toString(),
  "Swift.Int64": (p) => p.readS64().toString(),
  "Swift.UInt": (p) => p.readU64().toString(),
  "Swift.UInt64": (p) => p.readU64().toString(),
  "Swift.Int32": (p) => p.readS32(),
  "Swift.UInt32": (p) => p.readU32(),
  "Swift.Int16": (p) => p.readS16(),
  "Swift.UInt16": (p) => p.readU16(),
  "Swift.Int8": (p) => p.readS8(),
  "Swift.UInt8": (p) => p.readU8(),
  // Passed as i1: only bit 0 is meaningful; upper bits may be garbage.
  "Swift.Bool": (p) => (p.readU8() & 1) !== 0,
  "Swift.Float": (p) => p.readFloat(),
  "Swift.Double": (p) => p.readDouble(),
  "CoreGraphics.CGFloat": (p) => p.readDouble(),
  "CoreFoundation.CGFloat": (p) => p.readDouble(),
  "Foundation.CGFloat": (p) => p.readDouble(),
};

function integerValue(handle: NativePointer, size: number, signed = false): number | string {
  if (size === 1) return signed ? handle.readS8() : handle.readU8();
  if (size === 2) return signed ? handle.readS16() : handle.readU16();
  if (size === 4) return signed ? handle.readS32() : handle.readU32();
  return (signed ? handle.readS64() : handle.readU64()).toString();
}

// Seconds between Unix epoch (1970) and Foundation's reference date (2001).
const REFERENCE_DATE_SECONDS = 978307200;

function dateValue(handle: NativePointer): string | number {
  const seconds = handle.readDouble();
  const date = new Date((seconds + REFERENCE_DATE_SECONDS) * 1000);
  return Number.isNaN(date.getTime()) ? seconds : date.toISOString();
}

// Strips bridge-object flag bits from the top byte of the Array storage pointer.
const STORAGE_ADDRESS_MASK = ptr("0x00fffffffffffff8");
// Offsets within Swift's _ContiguousArrayStorage header.
const ARRAY_COUNT_OFFSET = 16;
const ARRAY_ELEMENTS_OFFSET = 32;
const nativeStorageClasses = new Map<string, boolean>();

function isNativeArrayStorage(storage: NativePointer): boolean {
  const isa = storage.readPointer().toString();
  if (!nativeStorageClasses.has(isa)) {
    const name = new ObjC.Object(storage).$className;
    nativeStorageClasses.set(isa, /ContiguousArrayStorage|EmptyArrayStorage/.test(name));
  }
  return nativeStorageClasses.get(isa)!;
}

const alignUp = (value: number, alignment: number) => Math.ceil(value / alignment) * alignment;

function arrayValue(element: SwiftLayout | undefined, handle: NativePointer, settings: DecoderSettings): unknown {
  const storage = handle.readPointer().and(STORAGE_ADDRESS_MASK);
  if (storage.isNull()) return null;
  if (!isNativeArrayStorage(storage)) return decodeObject(new ObjC.Object(storage), settings).value;
  if (!element) return storage.toString();
  const count = storage.add(ARRAY_COUNT_OFFSET).readU64().toNumber();
  const stride = Math.max(1, alignUp(element.size, element.alignment));
  const elementSettings = childSettings(settings);
  const values: unknown[] = [];
  for (let i = 0; i < Math.min(count, settings.maxItems); i++) {
    values.push(decodeSwiftValue(element, storage.add(ARRAY_ELEMENTS_OFFSET + i * stride), elementSettings));
  }
  if (count > settings.maxItems) values.push(`[truncated at ${settings.maxItems}]`);
  return values;
}

const NULL_OPTIONAL_KINDS = new Set(["reference", "pointer", "array", "function"]);
const resilientLayouts = new WeakMap<SwiftLayout, SwiftLayout>();

function isNil(wrapped: SwiftLayout, handle: NativePointer): boolean | undefined {
  // Tag is i1: only bit 0 is meaningful; upper bits may be garbage.
  if (wrapped.extraInhabitants === 0) return (handle.add(wrapped.size).readU8() & 1) !== 0;
  if (NULL_OPTIONAL_KINDS.has(wrapped.shape.kind)) return handle.readPointer().isNull();
  const metadata = wrapped.metadata ?? metadataOfTypeName(wrapped.typeName);
  return metadata ? isNilByWitness(metadata, handle) : undefined;
}

function enumValue(layout: SwiftLayout & { shape: { kind: "enum" } }, handle: NativePointer, settings: DecoderSettings): unknown {
  if (!layout.metadata) return handle.toString();
  const tag = enumTag(layout.metadata, handle);
  const enumCase = layout.shape.cases[tag];
  if (!enumCase) return `[case ${tag}]`;
  if (!enumCase.payload) return enumCase.name;
  const marker = expansionLimit(settings);
  if (marker !== null) return { [enumCase.name]: marker };
  const payload = projectEnumPayload(layout.metadata, handle, layout.size);
  const value = enumCase.indirect ? payload.readPointer().toString() : decodeSwiftValue(enumCase.payload, payload, childSettings(settings));
  return { [enumCase.name]: value };
}

function dataValue(layout: SwiftLayout, handle: NativePointer, settings: DecoderSettings, asString = false): unknown {
  const metadata = layout.metadata ?? metadataOfTypeName(layout.typeName);
  const decoded =
    metadata &&
    bridgedObject(metadata, handle, (nsData) => {
      const [bytes, truncated] = nsDataBytes(nsData, settings.maxItems);
      if (!asString) return toHex(bytes) + (truncated ? "..." : "");
      return (truncated ? bytesToString(trimIncompleteUtf8Tail(bytes)) : bytesToString(bytes)) + (truncated ? "..." : "");
    });
  return decoded ?? handle.toString();
}

function decodeDataAsString(layout: SwiftLayout, handle: NativePointer, settings: DecoderSettings): unknown {
  if (layout.shape.kind === "optional") {
    const nil = isNil(layout.shape.wrapped, handle);
    if (nil === undefined) return handle.toString();
    return nil ? null : decodeDataAsString(layout.shape.wrapped, handle, settings);
  }
  return dataValue(layout, handle, settings, true);
}

export function decodeSwiftValue(layout: SwiftLayout, handle: NativePointer, settings: DecoderSettings): unknown {
  const { shape } = layout;
  switch (shape.kind) {
    case "primitive":
      return SWIFT_PRIMITIVE_READERS[layout.typeName]?.(handle) ?? handle.toString();
    case "integer":
      return integerValue(handle, layout.size, shape.signed);
    case "float":
      return layout.size === 4 ? handle.readFloat() : handle.readDouble();
    case "string":
      return readSwiftString(handle, settings.maxItems);
    case "pointer":
    case "function":
      return handle.readPointer().toString();
    case "reference": {
      const reference = handle.readPointer();
      if (reference.isNull()) return null;
      if (!shape.objc) return reference.toString();
      const decoded = decodeObject(new ObjC.Object(reference), settings);
      return shape.constant ? decoded.value : decoded;
    }
    case "data":
      return dataValue(layout, handle, settings);
    case "date":
      return dateValue(handle);
    case "array":
      return expansionLimit(settings) ?? arrayValue(shape.element, handle, settings);
    case "struct": {
      const marker = expansionLimit(settings);
      if (marker !== null) return marker;
      const fieldSettings = childSettings(settings);
      const result: Record<string, unknown> = {};
      const fields = shape.fields;
      for (let i = 0; i < fields.length; i++) {
        const field = fields[i];
        addEntry(result, field.name ?? String(i), decodeSwiftValue(field.layout, handle.add(field.offset), fieldSettings));
      }
      return result;
    }
    case "tuple": {
      const marker = expansionLimit(settings);
      if (marker !== null) return marker;
      const elementSettings = childSettings(settings);
      const elements = shape.elements;
      let allNamed = elements.length > 0;
      for (let i = 0; i < elements.length; i++) {
        if (!elements[i].name) {
          allNamed = false;
          break;
        }
      }
      if (allNamed) {
        const result: Record<string, unknown> = {};
        for (let i = 0; i < elements.length; i++) {
          const element = elements[i];
          addEntry(result, element.name!, decodeSwiftValue(element.layout, handle.add(element.offset), elementSettings));
        }
        return result;
      }
      const values: unknown[] = new Array(elements.length);
      for (let i = 0; i < elements.length; i++) {
        const element = elements[i];
        values[i] = decodeSwiftValue(element.layout, handle.add(element.offset), elementSettings);
      }
      return values;
    }
    case "optional": {
      const nil = isNil(shape.wrapped, handle);
      if (nil === undefined) return handle.toString();
      return nil ? null : decodeSwiftValue(shape.wrapped, handle, settings);
    }
    case "enum":
      return enumValue(layout as SwiftLayout & { shape: { kind: "enum" } }, handle, settings);
    case "opaque": {
      // Non-@frozen library types: prefer Objective-C bridging, then fall back to resilient layout.
      const bridged = layout.metadata && bridgedObject(layout.metadata, handle, (object) => decodeObject(object, settings).value);
      if (bridged !== undefined && bridged !== null) return bridged;
      if (!shape.resilient) return handle.toString();
      let resilientLayout = resilientLayouts.get(layout);
      if (!resilientLayout) {
        resilientLayout = { ...layout, shape: shape.resilient };
        resilientLayouts.set(layout, resilientLayout);
      }
      return decodeSwiftValue(resilientLayout, handle, settings);
    }
  }
}

export class SwiftStringDecoder extends Decoder<SwiftValue> {
  readonly decoderName = "SwiftStringDecoder";
  readonly description = "Decodes a `Swift.String` as a string, up to `maxItems` bytes.";

  decode(value: SwiftValue): DecodedValue {
    return { type: this.type, name: this.name, value: readSwiftString(value.handle, this.settings.maxItems) };
  }
}

export class SwiftDataStringDecoder extends Decoder<SwiftValue> {
  readonly decoderName = "SwiftDataStringDecoder";
  readonly description = "Decodes a `Foundation.Data` (or `Optional<Foundation.Data>`) as UTF-8 text, up to `maxItems` bytes.";

  constructor(
    decodable: Decodable,
    private readonly layout: SwiftLayout,
  ) {
    super(decodable);
  }

  decode(value: SwiftValue): DecodedValue {
    return { type: this.type, name: this.name, value: decodeDataAsString(this.layout, value.handle, this.settings) };
  }
}

function unwrapOptional(layout: SwiftLayout, handle: NativePointer, decodeInner: (inner: SwiftLayout) => unknown): unknown {
  if (layout.shape.kind === "optional") {
    const nil = isNil(layout.shape.wrapped, handle);
    if (nil === undefined) return handle.toString();
    return nil ? null : unwrapOptional(layout.shape.wrapped, handle, decodeInner);
  }
  return decodeInner(layout);
}

function unsignedBits(handle: NativePointer, size: number): UInt64 {
  if (size === 1) return uint64(handle.readU8());
  if (size === 2) return uint64(handle.readU16());
  if (size === 4) return uint64(handle.readU32());
  return handle.readU64();
}

const PRIMITIVE_INT_INFO: Record<string, { size: number; signed: boolean }> = {
  "Swift.Int": { size: 8, signed: true },
  "Swift.Int64": { size: 8, signed: true },
  "Swift.UInt": { size: 8, signed: false },
  "Swift.UInt64": { size: 8, signed: false },
  "Swift.Int32": { size: 4, signed: true },
  "Swift.UInt32": { size: 4, signed: false },
  "Swift.Int16": { size: 2, signed: true },
  "Swift.UInt16": { size: 2, signed: false },
  "Swift.Int8": { size: 1, signed: true },
  "Swift.UInt8": { size: 1, signed: false },
};

const PRIMITIVE_FLOAT_SIZES: Record<string, number> = {
  "Swift.Float": 4,
  "Swift.Double": 8,
  "CoreGraphics.CGFloat": 8,
  "CoreFoundation.CGFloat": 8,
  "Foundation.CGFloat": 8,
};

function swiftValueBytes(layout: SwiftLayout, handle: NativePointer, limit: number): [bytes: Uint8Array, truncated: boolean] | undefined {
  if (layout.shape.kind === "data") {
    const metadata = layout.metadata ?? metadataOfTypeName(layout.typeName);
    return (metadata && bridgedObject(metadata, handle, (nsData) => nsDataBytes(nsData, limit))) || undefined;
  }
  if (layout.shape.kind === "string") {
    const result = readSwiftStringBytes(handle, limit);
    if ("bytes" in result) return [result.bytes, result.truncated];
    if ("bridged" in result) {
      const cut = Number(result.bridged.length()) > limit;
      const utf8 = (cut ? result.bridged.substringToIndex_(limit) : result.bridged).dataUsingEncoding_allowLossyConversion_(4, true);
      const [bytes, truncated] = nsDataBytes(utf8, limit);
      return [bytes, cut || truncated];
    }
  }
  return undefined;
}

export class SwiftHexDecoder extends Decoder<SwiftValue> {
  readonly decoderName = "SwiftHexDecoder";
  readonly description = "Decodes a `Foundation.Data`, `Swift.String` or number as hex, up to `maxItems` bytes.";

  constructor(
    decodable: Decodable,
    private readonly layout: SwiftLayout,
  ) {
    super(decodable);
  }

  decode(value: SwiftValue): DecodedValue {
    const decoded = unwrapOptional(this.layout, value.handle, (inner) => {
      const byteResult = swiftValueBytes(inner, value.handle, this.settings.maxItems);
      if (byteResult) {
        const [bytes, truncated] = byteResult;
        return toHex(bytes) + (truncated ? "..." : "");
      }
      if (inner.shape.kind === "integer" || inner.shape.kind === "float") {
        return "0x" + unsignedBits(value.handle, inner.size).toString(16);
      }
      const intInfo = PRIMITIVE_INT_INFO[inner.typeName];
      if (intInfo) return "0x" + unsignedBits(value.handle, intInfo.size).toString(16);
      const floatSize = PRIMITIVE_FLOAT_SIZES[inner.typeName];
      if (floatSize) return "0x" + unsignedBits(value.handle, floatSize).toString(16);
      return value.handle.toString();
    });
    return { type: this.type, name: this.name, value: decoded };
  }
}

export class SwiftBase64Decoder extends Decoder<SwiftValue> {
  readonly decoderName = "SwiftBase64Decoder";
  readonly description = "Base64-decodes a `Swift.String` or `Foundation.Data`, as text if printable, otherwise as hex, up to `maxItems` bytes.";

  constructor(
    decodable: Decodable,
    private readonly layout: SwiftLayout,
  ) {
    super(decodable);
  }

  decode(value: SwiftValue): DecodedValue {
    const { maxItems } = this.settings;
    const decoded = unwrapOptional(this.layout, value.handle, (inner) => {
      const byteResult = swiftValueBytes(inner, value.handle, base64ReadLimit(maxItems));
      if (!byteResult) return value.handle.toString();
      const [bytes, truncated] = byteResult;
      return decodeBase64Value(bytesToString(bytes), maxItems, truncated);
    });
    return { type: this.type, name: this.name, value: decoded };
  }
}

function readIntegerForConstants(layout: SwiftLayout, handle: NativePointer): { value: number | string; bits: UInt64 } | undefined {
  if (layout.shape.kind === "integer") {
    return { value: integerValue(handle, layout.size, layout.shape.signed), bits: unsignedBits(handle, layout.size) };
  }
  const intInfo = PRIMITIVE_INT_INFO[layout.typeName];
  if (intInfo) {
    return { value: integerValue(handle, intInfo.size, intInfo.signed), bits: unsignedBits(handle, intInfo.size) };
  }
  return undefined;
}

export class SwiftConstantsDecoder extends Decoder<SwiftValue> {
  readonly decoderName = "SwiftConstantsDecoder";
  readonly description = "Decodes a Swift integer or imported C enum as the name of its constant.";

  private readonly constants: Record<string, number>;

  constructor(
    decodable: Decodable,
    private readonly layout: SwiftLayout,
  ) {
    super(decodable);
    const constants = decodable.settings.decoderOptions?.constants;
    if (!constants) throw new Error("decoder 'constants' requires decoderOptions.constants");
    this.constants = constants;
  }

  decode(value: SwiftValue): DecodedValue {
    const decoded = unwrapOptional(this.layout, value.handle, (inner) => {
      const int = readIntegerForConstants(inner, value.handle);
      return int ? decodeConstant(int.value, this.constants) : value.handle.toString();
    });
    return { type: this.type, name: this.name, value: decoded };
  }
}

export class SwiftBitmaskDecoder extends Decoder<SwiftValue> {
  readonly decoderName = "SwiftBitmaskDecoder";
  readonly description = "Decodes a Swift integer or imported C option set as the names of the constants whose bits are set.";

  private readonly constantSet: { constants: Record<string, number> };

  constructor(
    decodable: Decodable,
    private readonly layout: SwiftLayout,
  ) {
    super(decodable);
    const constants = decodable.settings.decoderOptions?.constants;
    if (!constants) throw new Error("decoder 'bitmask' requires decoderOptions.constants");
    this.constantSet = { constants };
  }

  decode(value: SwiftValue): DecodedValue {
    const decoded = unwrapOptional(this.layout, value.handle, (inner) => {
      const int = readIntegerForConstants(inner, value.handle);
      return int ? decodeBitmask(int.bits, this.constantSet) : value.handle.toString();
    });
    return { type: this.type, name: this.name, value: decoded };
  }
}

export class SwiftPrimitiveDecoder extends Decoder<SwiftValue> {
  readonly decoderName = "SwiftPrimitiveDecoder";
  readonly description =
    "Decodes the standard library's integer, floating point and `Bool` types; 64-bit integers become decimal strings to keep their precision.";

  decode(value: SwiftValue): DecodedValue {
    return { type: this.type, name: this.name, value: SWIFT_PRIMITIVE_READERS[this.type](value.handle) };
  }
}

export class SwiftValueDecoder extends Decoder<SwiftValue> {
  readonly decoderName = "SwiftValueDecoder";
  readonly description =
    "Decodes a Swift value by its type's layout: a struct as an object of its fields, a tuple as an array, an enum as the name of its case (with its payload), an Optional as null or its value, an Array element by element, a Foundation type as the Objective-C object it bridges to (e.g. `URL` as its absolute string, `Data` as hex), a `Date` as ISO 8601, an Objective-C object by its class, and a Swift class instance, or bytes frooky doesn't know the meaning of, as an address.";

  constructor(
    decodable: Decodable,
    private readonly layout: SwiftLayout,
  ) {
    super(decodable);
  }

  decode(value: SwiftValue): DecodedValue {
    return { type: this.type, name: this.name, value: decodeSwiftValue(this.layout, value.handle, this.settings) };
  }
}

export class SwiftFallbackDecoder extends Decoder<SwiftValue> {
  readonly decoderName = "SwiftFallbackDecoder";
  readonly description = "Used for Swift types frooky doesn't know the layout of: outputs the address of the value.";

  decode(value: SwiftValue): DecodedValue {
    return { type: this.type, name: this.name, value: value.handle.toString() };
  }
}
