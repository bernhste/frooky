import ObjC from "frida-objc-bridge";
import type { RuntimeInstance } from "frida-swift-bridge/dist/lib/types.js";
import { Decoder } from "../../../shared/decoders/baseDecoder";
import { DecodedValue } from "../../../shared/decoders/decodedValue";
import { bytesToString, trimIncompleteUtf8Tail } from "../../../shared/utils";
import { decodeObject, nsStringValue } from "../../objc/decoders/objcObjectDecoder";

// Layout of `Swift.String` on 64-bit platforms (stdlib/public/core/StringObject.swift): two words, the flags in the top
// nibble of the second one: bit 63 immortal, bit 62 ASCII (small) or bridged (large), bit 61 small, bit 60 foreign.
// - small: up to 15 UTF-8 bytes inline in both words, the count in bits 56-59 of the second word
// - native large: the count in the low 48 bits of the first word; the second word holds the address of the storage
//   object, whose UTF-8 code units follow a 32 byte header
// - bridged: the second word holds the address of an NSString
const SMALL_FLAG = 1n << 61n;
const BRIDGED_FLAG = 1n << 62n;
const FOREIGN_FLAG = 1n << 60n;
const ADDRESS_MASK = 0x0fffffffffffffffn;
const COUNT_MASK = 0x0000ffffffffffffn;
const NATIVE_HEADER_SIZE = 32;

// The text of the `Swift.String` at `handle`, at most `maxItems` bytes
export function readSwiftString(handle: NativePointer, maxItems: number): string {
  const countAndFlags = BigInt(handle.readU64().toString());
  const object = BigInt(handle.add(8).readU64().toString());

  if (object & SMALL_FLAG) {
    const count = Number((object >> 56n) & 0xfn);
    const bytes = new Uint8Array(count);
    for (let i = 0; i < count; i++) {
      const word = i < 8 ? countAndFlags : object;
      bytes[i] = Number((word >> BigInt((i % 8) * 8)) & 0xffn);
    }
    return bytesToString(bytes);
  }

  const address = ptr((object & ADDRESS_MASK).toString());
  if (object & BRIDGED_FLAG) return nsStringValue(new ObjC.Object(address), maxItems);
  if (object & FOREIGN_FLAG) return "[foreign Swift string not decoded]";

  const count = Number(countAndFlags & COUNT_MASK);
  const readLength = Math.min(count, maxItems);
  const raw = readLength > 0 ? address.add(NATIVE_HEADER_SIZE).readByteArray(readLength) : null;
  const bytes = raw === null ? new Uint8Array(0) : new Uint8Array(raw);
  // a cut multi-byte character would make the whole string decode as ASCII
  return count > readLength ? bytesToString(trimIncompleteUtf8Tail(bytes)) + "..." : bytesToString(bytes);
}

export class SwiftStringDecoder extends Decoder<RuntimeInstance> {
  readonly decoderName = "SwiftStringDecoder";
  readonly description = "Decodes a `Swift.String` as a string, up to `maxItems` bytes.";

  decode(value: RuntimeInstance): DecodedValue {
    return { type: this.type, name: this.name, value: readSwiftString(value.handle, this.settings.maxItems) };
  }
}

type PrimitiveReader = (handle: NativePointer) => number | boolean | string;

// 64-bit values are decimal strings, as a JS number has only 53 bits of precision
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
  "Swift.Bool": (p) => p.readU8() !== 0,
  "Swift.Float": (p) => p.readFloat(),
  "Swift.Double": (p) => p.readDouble(),
  "CoreGraphics.CGFloat": (p) => p.readDouble(),
};

// The bridge passes these structs as a value whose handle points to their bytes
export class SwiftPrimitiveDecoder extends Decoder<RuntimeInstance> {
  readonly decoderName = "SwiftPrimitiveDecoder";
  readonly description =
    "Decodes the standard library's integer, floating point and `Bool` types; 64-bit integers become decimal strings to keep their precision.";

  decode(value: RuntimeInstance): DecodedValue {
    return { type: this.type, name: this.name, value: SWIFT_PRIMITIVE_READERS[this.type](value.handle) };
  }
}

// An Objective-C class as Swift names it, e.g. `__C.NSData`: decoded by its runtime class like an Objective-C object
export class SwiftObjcObjectDecoder extends Decoder<RuntimeInstance> {
  readonly decoderName = "SwiftObjcObjectDecoder";
  readonly description = "Decodes an Objective-C object (e.g. `__C.NSData`) by its class, like the Objective-C decoders.";

  decode(value: RuntimeInstance): DecodedValue {
    const handle = value.handle;
    return { type: this.type, name: this.name, value: handle.isNull() ? null : decodeObject(new ObjC.Object(handle), this.settings) };
  }
}

// Any other value: its address, e.g. of a class instance, or of the bytes of a struct or enum
export class SwiftFallbackDecoder extends Decoder<RuntimeInstance> {
  readonly decoderName = "SwiftFallbackDecoder";
  readonly description = "Used for Swift types frooky can't decode: outputs the address of the value.";

  decode(value: RuntimeInstance): DecodedValue {
    return { type: this.type, name: this.name, value: value.handle.toString() };
  }
}
