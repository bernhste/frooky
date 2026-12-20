import ObjC from "frida-objc-bridge";
import { Decoder } from "../../../shared/decoders/baseDecoder";
import { DecodedValue } from "../../../shared/decoders/decodedValue";
import { childSettings, expansionLimit } from "../../../shared/decoders/recursiveDecoder";
import { DecoderSettings } from "../../../shared/frookySettings";
import { addEntry, base64ReadLimit, decodeBase64Value, formatBytes, toHex, toUtf8, truncateString } from "../../../shared/utils";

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
type ClassInfo = { family: ObjectFamily; publicName: string };
const classInfoCache = new Map<string, ClassInfo>();

function runtimeClassKey(handle: NativePointer): string {
  return (ObjC.api.object_getClass(handle) as NativePointer).toString();
}

function classInfo(object: ObjC.Object): ClassInfo {
  const key = runtimeClassKey(object.handle);
  let info = classInfoCache.get(key);
  if (info === undefined) {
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
    info = { family, publicName: publicName ?? object.$className };
    classInfoCache.set(key, info);
  }
  return info;
}

type NSStringMessages = {
  length(nsString: NativePointer): number;
  substringToIndex(nsString: NativePointer, index: number): NativePointer;
  utf8String(nsString: NativePointer): NativePointer;
};
let nsStringMessages: NSStringMessages | undefined;

// Every new ObjC.Object looks its methods up again, which takes ~100 us for a string.
function resolveNSStringMessages(): NSStringMessages {
  const msgSend = Module.getGlobalExportByName("objc_msgSend");
  const getLength = new NativeFunction(msgSend, "ulong", ["pointer", "pointer"]);
  const getSubstring = new NativeFunction(msgSend, "pointer", ["pointer", "pointer", "ulong"]);
  const getUtf8String = new NativeFunction(msgSend, "pointer", ["pointer", "pointer"]);
  const [length, substringToIndex, utf8String] = ["length", "substringToIndex:", "UTF8String"].map((name) => ObjC.selector(name));
  return {
    length: (nsString) => Number(getLength(nsString, length)),
    substringToIndex: (nsString, index) => getSubstring(nsString, substringToIndex, index),
    utf8String: (nsString) => getUtf8String(nsString, utf8String),
  };
}

function nsStringValue(nsString: NativePointer, maxLength: number): string {
  const messages = (nsStringMessages ??= resolveNSStringMessages());
  const shown = messages.length(nsString) > maxLength ? messages.substringToIndex(nsString, maxLength + 1) : nsString;
  return truncateString(String(messages.utf8String(shown).readUtf8String()), maxLength);
}

// Reads a string without an ObjC.Object. Only objects get into the cache, so a class passed as `id` isn't found.
function decodeCachedString(handle: NativePointer, settings: DecoderSettings): DecodedValue | undefined {
  const info = classInfoCache.get(runtimeClassKey(handle));
  return info?.family === "string" ? { type: info.publicName, value: nsStringValue(handle, settings.maxLength) } : undefined;
}

export function nsDataBytes(nsData: ObjC.Object, maxLength: number): [bytes: Uint8Array, truncated: boolean] {
  const length = Number(nsData.length());
  const readLength = Math.min(length, maxLength);
  const raw = readLength > 0 ? (nsData.bytes() as NativePointer).readByteArray(readLength) : null;
  return [raw === null ? new Uint8Array(0) : new Uint8Array(raw), length > readLength];
}

function description(object: ObjC.Object, maxLength: number): string {
  return truncateString(String(object), maxLength);
}

function numberValue(number: ObjC.Object): boolean | number | string {
  if (number.$className === "__NSCFBoolean") return Boolean(number.boolValue());
  // The ObjC bridge returns const char * as a JS string.
  const enc = number.objCType() as string;
  if (enc === "B") return Boolean(number.boolValue());
  if (enc === "f" || enc === "d") {
    const value = Number(number.doubleValue());
    return Number.isFinite(value) ? value : String(number.stringValue());
  }
  if (enc === "c" || enc === "C" || enc === "s" || enc === "S" || enc === "i" || enc === "I") {
    return Number(number.longLongValue());
  }
  if (enc === "q" || enc === "l") {
    const raw = number.longLongValue() as Int64;
    const value = raw.toNumber();
    // Keep 64-bit integers beyond 2^53 as decimal strings to avoid precision loss.
    return Number.isSafeInteger(value) ? value : raw.toString();
  }
  if (enc === "Q" || enc === "L") {
    const raw = number.unsignedLongLongValue() as UInt64;
    const value = raw.toNumber();
    return Number.isSafeInteger(value) ? value : raw.toString();
  }
  const text = String(number.stringValue());
  const value = Number(text);
  return Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)) ? value : text;
}

export function decodeObjectAt(handle: NativePointer, settings: DecoderSettings): DecodedValue {
  return decodeCachedString(handle, settings) ?? decodeObject(new ObjC.Object(handle), settings);
}

export function decodeObject(object: ObjC.Object, settings: DecoderSettings): DecodedValue {
  const string = decodeCachedString(object.handle, settings);
  if (string !== undefined) return string;
  if (object.$kind !== "instance") return { type: "Class", value: object.$className };
  const { family, publicName } = classInfo(object);
  const { maxItems, maxLength } = settings;

  switch (family) {
    case "string":
      return { type: publicName, value: nsStringValue(object.handle, maxLength) };
    case "data": {
      const [bytes, truncated] = nsDataBytes(object, maxLength);
      return { type: publicName, value: formatBytes(bytes, settings.byteFormat, truncated) };
    }
    case "number":
      return { type: publicName, value: numberValue(object) };
    case "decimal":
      return { type: publicName, value: String(object.stringValue()) };
    case "url": {
      const url = object.absoluteString();
      return { type: publicName, value: url === null ? null : String(url) };
    }
    case "null":
      return { type: publicName, value: null };
    case "array": {
      const marker = expansionLimit(settings);
      if (marker !== null) return { type: publicName, value: marker };
      const count = Number(object.count());
      const elementSettings = childSettings(settings);
      const values: unknown[] = [];
      for (let i = 0; i < Math.min(count, maxItems); i++) values.push(decodeObjectOrNull(object.objectAtIndex_(i), elementSettings));
      if (count > maxItems) values.push(`[truncated at ${maxItems}]`);
      return { type: publicName, value: values };
    }
    case "set": {
      const marker = expansionLimit(settings);
      if (marker !== null) return { type: publicName, value: marker };
      const count = Number(object.count());
      const enumerator = object.objectEnumerator();
      const elementSettings = childSettings(settings);
      const values: unknown[] = [];
      const limit = Math.min(count, maxItems);
      for (let i = 0; i < limit; i++) {
        const element: ObjC.Object | null = enumerator.nextObject();
        if (element === null) break;
        values.push(decodeObject(element, elementSettings));
      }
      if (count > maxItems) values.push(`[truncated at ${maxItems}]`);
      return { type: publicName, value: values };
    }
    case "dictionary": {
      const marker = expansionLimit(settings);
      if (marker !== null) return { type: publicName, value: marker };
      const count = Number(object.count());
      const enumerator = object.keyEnumerator();
      const entrySettings = childSettings(settings);
      // JSON object keys must be strings, so keys are formatted via -description.
      const entries: Record<string, unknown> = {};
      const limit = Math.min(count, maxItems);
      for (let i = 0; i < limit; i++) {
        const key: ObjC.Object | null = enumerator.nextObject();
        if (key === null) break;
        addEntry(entries, description(key, maxLength), decodeObjectOrNull(object.objectForKey_(key), entrySettings));
      }
      if (count > maxItems) addEntry(entries, "...", `[truncated at ${maxItems}]`);
      return { type: publicName, value: entries };
    }
    default:
      return { type: publicName, value: description(object, maxLength) };
  }
}

function decodeObjectOrNull(object: ObjC.Object | null, settings: DecoderSettings): DecodedValue {
  return object === null ? { type: "null", value: null } : decodeObject(object, settings);
}

// Untyped id/instancetype values preserve their runtime class in the output, matching Java Object.
export class ObjcObjectDecoder extends Decoder<NativePointer> {
  readonly decoderName = "ObjcObjectDecoder";
  readonly description =
    "Decodes an object by its class: NSString as a string, NSData according to `byteFormat`, NSNumber as a number, NSDecimalNumber as its decimal string, NSArray, NSSet and NSDictionary element by element, NSURL as its absolute string, anything else as its `-description`.";

  private readonly isUntyped = /^(id|instancetype)\b/.test(this.type.trim());

  decode(value: NativePointer): DecodedValue {
    if (value.isNull()) return { type: this.type, name: this.name, value: null };
    const decoded = decodeObjectAt(value, this.settings);
    return { type: this.type, name: this.name, value: this.isUntyped ? decoded : decoded.value };
  }
}

export class ObjcDescriptionDecoder extends Decoder<NativePointer> {
  readonly decoderName = "ObjcDescriptionDecoder";
  readonly description = "Decodes an `NSData` as UTF-8 text and any other object as its `-description`, up to `maxLength` bytes or characters.";

  decode(value: NativePointer): DecodedValue {
    if (value.isNull()) return { type: this.type, name: this.name, value: null };
    const object = new ObjC.Object(value);
    if (classInfo(object).family === "data") {
      const [bytes, truncated] = nsDataBytes(object, this.settings.maxLength);
      return { type: this.type, name: this.name, value: formatBytes(bytes, "string", truncated) };
    }
    return { type: this.type, name: this.name, value: description(object, this.settings.maxLength) };
  }
}

function objectBytes(object: ObjC.Object, limit: number): [bytes: Uint8Array, truncated: boolean] {
  const { family } = classInfo(object);
  if (family === "data") return nsDataBytes(object, limit);
  const text: ObjC.Object | null = family === "string" ? object : object.description();
  if (text === null) return [new Uint8Array(0), false];
  // A UTF-16 code unit encodes to at least one UTF-8 byte, so `limit` code units bound the byte count.
  const cut = Number(text.length()) > limit;
  // Lossy conversion turns lone surrogates into `?` instead of returning nil.
  const utf8 = (cut ? text.substringToIndex_(limit) : text).dataUsingEncoding_allowLossyConversion_(NS_UTF8_STRING_ENCODING, true);
  const [bytes, truncated] = nsDataBytes(utf8, limit);
  return [bytes, cut || truncated];
}

export class ObjcHexDecoder extends Decoder<NativePointer> {
  readonly decoderName = "ObjcHexDecoder";
  readonly description =
    "Decodes the bytes of an NSData (or the UTF-8 of an NSString or another object's `-description`) as hex, up to `maxLength` bytes.";

  decode(value: NativePointer): DecodedValue {
    if (value.isNull()) return { type: this.type, name: this.name, value: null };
    const [bytes, truncated] = objectBytes(new ObjC.Object(value), this.settings.maxLength);
    return { type: this.type, name: this.name, value: toHex(bytes) + (truncated ? "..." : "") };
  }
}

export class ObjcBase64Decoder extends Decoder<NativePointer> {
  readonly decoderName = "ObjcBase64Decoder";
  readonly description =
    "Base64-decodes an NSString (or the text in an NSData), as text if the bytes are printable text, otherwise as hex, up to `maxLength` bytes.";

  decode(value: NativePointer): DecodedValue {
    if (value.isNull()) return { type: this.type, name: this.name, value: null };
    const { maxLength } = this.settings;
    const [bytes, truncated] = objectBytes(new ObjC.Object(value), base64ReadLimit(maxLength));
    return { type: this.type, name: this.name, value: decodeBase64Value(toUtf8(bytes), maxLength, truncated) };
  }
}

export class ObjcObjectPointerDecoder extends Decoder<NativePointer> {
  readonly decoderName = "ObjcObjectPointerDecoder";
  readonly description = "Decodes the object a pointer points to, e.g. the `NSError` of an `NSError **` out parameter.";

  decode(value: NativePointer): DecodedValue {
    if (value.isNull()) return { type: this.type, name: this.name, value: null };
    const object = value.readPointer();
    return { type: this.type, name: this.name, value: object.isNull() ? null : decodeObjectAt(object, this.settings) };
  }
}

export class ObjcSelectorDecoder extends Decoder<NativePointer> {
  readonly decoderName = "ObjcSelectorDecoder";
  readonly description = "Decodes a selector (`SEL`) as its name, e.g. `setObject:forKey:`.";

  decode(value: NativePointer): DecodedValue {
    return { type: this.type, name: this.name, value: value.isNull() ? null : ObjC.selectorAsString(value) };
  }
}

export class ObjcClassDecoder extends Decoder<NativePointer> {
  readonly decoderName = "ObjcClassDecoder";
  readonly description = "Decodes a class (`Class`) as its name.";

  decode(value: NativePointer): DecodedValue {
    return { type: this.type, name: this.name, value: value.isNull() ? null : ObjC.api.class_getName(value).readUtf8String() };
  }
}

// For unions, bit fields, vectors and C++ classes passed by value, and for the arguments after them, whose registers frooky doesn't know.
export class ObjcUnsupportedDecoder extends Decoder<NativePointer> {
  readonly decoderName = "ObjcUnsupportedDecoder";
  readonly description = "Used for values frooky can't decode, e.g. a union passed by value.";

  decode(): DecodedValue {
    return { type: this.type, name: this.name, value: `[${this.type} not decoded]` };
  }
}
