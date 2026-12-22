import ObjC from "frida-objc-bridge";
import { Decoder } from "../../../shared/decoders/baseDecoder";
import type { DecodedValue } from "../../../shared/decoders/decodedValue";
import { childSettings, expansionLimit } from "../../../shared/decoders/recursiveDecoder";
import type { DecoderSettings } from "../../../shared/frookySettings";
import { addEntry, addressHashCode, truncateString } from "../../../shared/utils";
import { bytesToString, base64ReadLimit, decodeBase64Value, formatBytes, toHex } from "../../../shared/bytes";
import { objcMessages } from "../objcMessages";

const NS_UTF8_STRING_ENCODING = 4;

type ObjectFamily = "string" | "data" | "number" | "decimal" | "array" | "set" | "dictionary" | "url" | "null" | "other";

const FAMILY_BY_CLASS: Record<string, ObjectFamily> = {
  NSString: "string",
  NSData: "data",
  NSNumber: "number",
  // A subclass of NSNumber, but its decimal string keeps the digits a double can't hold.
  NSDecimalNumber: "decimal",
  NSArray: "array",
  NSOrderedSet: "array",
  NSSet: "set",
  NSDictionary: "dictionary",
  NSURL: "url",
  NSNull: "null",
};

// Cached per runtime class because Foundation class clusters expose private subclasses (e.g. __NSCFString).
type ClassInfo = { family: ObjectFamily; className: string; publicName: string };
const classInfoCache = new Map<string, ClassInfo>();

// Returns undefined for a class, which has a class of its own (the metaclass).
function classInfo(handle: NativePointer): ClassInfo | undefined {
  const key = (ObjC.api.object_getClass(handle) as NativePointer).toString();
  let info = classInfoCache.get(key);
  if (info === undefined) {
    const object = new ObjC.Object(handle);
    if (object.$kind !== "instance") return undefined;
    let family: ObjectFamily = "other";
    let publicName: string | undefined;
    for (let cls: ObjC.Object | null = object.$class; cls !== null; cls = cls.$superClass) {
      const name = cls.$className;
      // Skip private class-cluster subclasses (e.g. __NSCFString, NSTaggedPointerString, NSPathStore2).
      if (publicName === undefined && !name.startsWith("_") && !name.startsWith("NSTagged") && !name.startsWith("NSPath")) publicName = name;
      if (FAMILY_BY_CLASS[name]) {
        family = FAMILY_BY_CLASS[name];
        publicName = name;
        break;
      }
    }
    const className = object.$className;
    info = { family, className, publicName: publicName ?? className };
    classInfoCache.set(key, info);
  }
  return info;
}

function className(handle: NativePointer): string {
  return classInfo(handle)?.className ?? new ObjC.Object(handle).$className;
}

function nsStringValue(nsString: NativePointer, maxLength: number = Infinity): string {
  const isCut = Number(objcMessages.length(nsString)) > maxLength;
  const shown = isCut ? objcMessages.substringToIndex(nsString, maxLength + 1) : nsString;
  return truncateString(String(objcMessages.utf8String(shown).readUtf8String()), maxLength);
}

function nsDataBytes(nsData: NativePointer, maxLength: number): [bytes: Uint8Array, truncated: boolean] {
  const length = Number(objcMessages.length(nsData));
  const readLength = Math.min(length, maxLength);
  const raw = readLength > 0 ? objcMessages.bytes(nsData).readByteArray(readLength) : null;
  return [raw === null ? new Uint8Array(0) : new Uint8Array(raw), length > readLength];
}

function description(handle: NativePointer, maxLength: number): string {
  const text = objcMessages.description(handle);
  return text.isNull() ? truncateString(className(handle), maxLength) : nsStringValue(text, maxLength);
}

function numberValue(number: NativePointer, isBoolean: boolean): boolean | number | string {
  if (isBoolean) return Boolean(objcMessages.boolValue(number));
  const enc = objcMessages.objCType(number).readUtf8String() ?? "?";
  if (enc === "B") return Boolean(objcMessages.boolValue(number));
  if (enc === "f" || enc === "d") {
    const value = objcMessages.doubleValue(number);
    return Number.isFinite(value) ? value : nsStringValue(objcMessages.stringValue(number));
  }
  if ("cCsSiI".includes(enc)) return Number(objcMessages.longLongValue(number));
  if ("qlQL".includes(enc)) {
    const raw = enc === "q" || enc === "l" ? objcMessages.longLongValue(number) : objcMessages.unsignedLongLongValue(number);
    const value = raw.toNumber();
    // Keep 64-bit integers beyond 2^53 as decimal strings to avoid precision loss.
    return Number.isSafeInteger(value) ? value : raw.toString();
  }
  const text = nsStringValue(objcMessages.stringValue(number));
  const value = Number(text);
  return Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)) ? value : text;
}

export function decodeObject(object: NativePointer, settings: DecoderSettings): DecodedValue {
  const info = classInfo(object);
  if (info === undefined) return { type: "Class", value: className(object) };
  const { family, publicName } = info;
  const { maxItems, maxLength } = settings;

  switch (family) {
    case "string":
      return { type: publicName, value: nsStringValue(object, maxLength) };
    case "data": {
      const [bytes, truncated] = nsDataBytes(object, maxLength);
      return { type: publicName, value: formatBytes(bytes, settings.byteFormat, truncated) };
    }
    case "number":
      return { type: publicName, value: numberValue(object, info.className === "__NSCFBoolean") };
    case "decimal":
      return { type: publicName, value: nsStringValue(objcMessages.stringValue(object)) };
    case "url": {
      const url = objcMessages.absoluteString(object);
      return { type: publicName, value: url.isNull() ? null : nsStringValue(url) };
    }
    case "null":
      return { type: publicName, value: null };
    case "array": {
      const marker = expansionLimit(settings);
      if (marker !== null) return { type: publicName, value: marker };
      const count = Number(objcMessages.count(object));
      const elementSettings = childSettings(settings);
      const values: unknown[] = [];
      for (let i = 0; i < Math.min(count, maxItems); i++) values.push(decodeObjectOrNull(objcMessages.objectAtIndex(object, i), elementSettings));
      if (count > maxItems) values.push(`[truncated at ${maxItems}]`);
      return { type: publicName, value: values };
    }
    case "set": {
      const marker = expansionLimit(settings);
      if (marker !== null) return { type: publicName, value: marker };
      const count = Number(objcMessages.count(object));
      const enumerator = objcMessages.objectEnumerator(object);
      const elementSettings = childSettings(settings);
      const values: unknown[] = [];
      const limit = Math.min(count, maxItems);
      for (let i = 0; i < limit; i++) {
        const element = objcMessages.nextObject(enumerator);
        if (element.isNull()) break;
        values.push(decodeObject(element, elementSettings));
      }
      if (count > maxItems) values.push(`[truncated at ${maxItems}]`);
      return { type: publicName, value: values };
    }
    case "dictionary": {
      const marker = expansionLimit(settings);
      if (marker !== null) return { type: publicName, value: marker };
      const count = Number(objcMessages.count(object));
      const enumerator = objcMessages.keyEnumerator(object);
      const entrySettings = childSettings(settings);
      // JSON object keys must be strings, so keys are formatted via -description.
      const entries: Record<string, unknown> = {};
      const limit = Math.min(count, maxItems);
      for (let i = 0; i < limit; i++) {
        const key = objcMessages.nextObject(enumerator);
        if (key.isNull()) break;
        addEntry(entries, description(key, maxLength), decodeObjectOrNull(objcMessages.objectForKey(object, key), entrySettings));
      }
      if (count > maxItems) addEntry(entries, "...", `[truncated at ${maxItems}]`);
      return { type: publicName, value: entries };
    }
    default:
      return { type: publicName, value: description(object, maxLength) };
  }
}

function decodeObjectOrNull(object: NativePointer, settings: DecoderSettings): DecodedValue {
  return object.isNull() ? { type: "null", value: null } : decodeObject(object, settings);
}

// Untyped id/instancetype values preserve their runtime class in the output, matching Java Object.
export class ObjcObjectDecoder extends Decoder<NativePointer> {
  readonly decoderName = "ObjcObjectDecoder";
  override readonly description =
    "Decodes an object by its class: NSString as a string, NSData according to `byteFormat`, NSNumber as a number, NSDecimalNumber as its decimal string, NSArray, NSSet and NSDictionary element by element, NSURL as its absolute string, anything else as its `-description`.";

  private readonly isUntyped = /^(id|instancetype)\b/.test(this.type.trim());

  decode(value: NativePointer): DecodedValue {
    if (value.isNull()) return { type: this.type, name: this.name, value: null };
    const decoded = decodeObject(value, this.settings);
    return { type: this.type, name: this.name, value: this.isUntyped ? decoded : decoded.value };
  }
}

export class ObjcDescriptionDecoder extends Decoder<NativePointer> {
  readonly decoderName = "ObjcDescriptionDecoder";
  override readonly description =
    "Decodes an `NSData` as UTF-8 text and any other object as its `-description`, up to `maxLength` bytes or characters.";

  decode(value: NativePointer): DecodedValue {
    if (value.isNull()) return { type: this.type, name: this.name, value: null };
    if (classInfo(value)?.family === "data") {
      const [bytes, truncated] = nsDataBytes(value, this.settings.maxLength);
      return { type: this.type, name: this.name, value: formatBytes(bytes, "string", truncated) };
    }
    return { type: this.type, name: this.name, value: description(value, this.settings.maxLength) };
  }
}

function objectBytes(object: NativePointer, limit: number): [bytes: Uint8Array, truncated: boolean] {
  const family = classInfo(object)?.family;
  if (family === "data") return nsDataBytes(object, limit);
  const text = family === "string" ? object : objcMessages.description(object);
  if (text.isNull()) return [new Uint8Array(0), false];
  // A UTF-16 code unit encodes to at least one UTF-8 byte, so `limit` code units bound the byte count.
  const cut = Number(objcMessages.length(text)) > limit;
  // Lossy conversion turns lone surrogates into `?` instead of returning nil.
  const utf8 = objcMessages.dataUsingEncoding(cut ? objcMessages.substringToIndex(text, limit) : text, NS_UTF8_STRING_ENCODING, 1);
  const [bytes, truncated] = nsDataBytes(utf8, limit);
  return [bytes, cut || truncated];
}

export class ObjcHexDecoder extends Decoder<NativePointer> {
  readonly decoderName = "ObjcHexDecoder";
  override readonly description =
    "Decodes the bytes of an NSData (or the UTF-8 of an NSString or another object's `-description`) as hex, up to `maxLength` bytes.";

  decode(value: NativePointer): DecodedValue {
    if (value.isNull()) return { type: this.type, name: this.name, value: null };
    const [bytes, truncated] = objectBytes(value, this.settings.maxLength);
    return { type: this.type, name: this.name, value: toHex(bytes) + (truncated ? "..." : "") };
  }
}

export class ObjcBase64Decoder extends Decoder<NativePointer> {
  readonly decoderName = "ObjcBase64Decoder";
  override readonly description =
    "Base64-decodes an NSString (or the text in an NSData), as text if the bytes are printable text, otherwise as hex, up to `maxLength` bytes.";

  decode(value: NativePointer): DecodedValue {
    if (value.isNull()) return { type: this.type, name: this.name, value: null };
    const { maxLength } = this.settings;
    const [bytes, truncated] = objectBytes(value, base64ReadLimit(maxLength));
    return { type: this.type, name: this.name, value: decodeBase64Value(bytesToString(bytes), maxLength, truncated) };
  }
}

// A tagged pointer holds the value itself, e.g. of a short NSString or a small NSNumber: it is no address of an object.
export function isTaggedPointer(pointer: NativePointer): boolean {
  return !pointer.shr(63).isNull();
}

export function objectIdentity(object: NativePointer): Pick<DecodedValue, "value" | "hashCode"> {
  return { value: classInfo(object)?.publicName ?? className(object), hashCode: addressHashCode(object) };
}

export class ObjcHashCodeDecoder extends Decoder<NativePointer> {
  readonly decoderName = "ObjcHashCodeDecoder";
  override readonly description = "Decodes an object as its class, with a hash of its address as `hashCode`, the `hashCode` of the events about it.";

  private readonly valueDecoder = new ObjcObjectDecoder(this.decodable);

  decode(value: NativePointer): DecodedValue {
    if (value.isNull()) return { type: this.type, name: this.name, value: null };
    if (isTaggedPointer(value)) return this.valueDecoder.decode(value);
    return { type: this.type, name: this.name, ...objectIdentity(value) };
  }
}

export class ObjcObjectPointerDecoder extends Decoder<NativePointer> {
  readonly decoderName = "ObjcObjectPointerDecoder";
  override readonly description = "Decodes the object a pointer points to, e.g. the `NSError` of an `NSError **` out parameter.";

  decode(value: NativePointer): DecodedValue {
    if (value.isNull()) return { type: this.type, name: this.name, value: null };
    const object = value.readPointer();
    return { type: this.type, name: this.name, value: object.isNull() ? null : decodeObject(object, this.settings) };
  }
}

export class ObjcSelectorDecoder extends Decoder<NativePointer> {
  readonly decoderName = "ObjcSelectorDecoder";
  override readonly description = "Decodes a selector (`SEL`) as its name, e.g. `setObject:forKey:`.";

  decode(value: NativePointer): DecodedValue {
    return { type: this.type, name: this.name, value: value.isNull() ? null : ObjC.selectorAsString(value) };
  }
}

export class ObjcClassDecoder extends Decoder<NativePointer> {
  readonly decoderName = "ObjcClassDecoder";
  override readonly description = "Decodes a class (`Class`) as its name.";

  decode(value: NativePointer): DecodedValue {
    return { type: this.type, name: this.name, value: value.isNull() ? null : ObjC.api.class_getName(value).readUtf8String() };
  }
}

// For unions, bit fields, vectors and C++ classes passed by value, and for the arguments after them, whose registers frooky doesn't know.
export class ObjcUnsupportedDecoder extends Decoder<NativePointer> {
  readonly decoderName = "ObjcUnsupportedDecoder";
  override readonly description = "Used for values frooky can't decode, e.g. a union passed by value.";

  decode(): DecodedValue {
    return { type: this.type, name: this.name, value: `[${this.type} not decoded]` };
  }
}
