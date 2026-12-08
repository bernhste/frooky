import ObjC from "frida-objc-bridge";
import { Decoder } from "../../../shared/decoders/baseDecoder";
import { DecodedValue } from "../../../shared/decoders/decodedValue";
import { childSettings, expansionLimit } from "../../../shared/decoders/recursiveDecoder";
import { DecoderSettings } from "../../../shared/frookySettings";
import {
  addEntry,
  base64ReadLimit,
  bytesToString,
  decodeBase64Value,
  toHex,
  toUtf8,
  trimIncompleteUtf8Tail,
  truncateString,
} from "../../../shared/utils";

// Foundation's `NSUTF8StringEncoding`
const NS_UTF8_STRING_ENCODING = 4;

// What an object is decoded as, by the Foundation class it is a kind of
type ObjectFamily = "string" | "data" | "number" | "array" | "set" | "dictionary" | "url" | "null" | "other";

const FAMILY_BY_CLASS: Record<string, ObjectFamily> = {
  NSString: "string",
  NSData: "data",
  NSNumber: "number",
  NSArray: "array",
  NSOrderedSet: "array",
  NSSet: "set",
  NSDictionary: "dictionary",
  NSURL: "url",
  NSNull: "null",
};

// Classes are looked up once: Foundation's class clusters give most objects a private class, e.g. `__NSCFString`
type ClassInfo = { family: ObjectFamily; publicName: string };
const classInfoCache = new Map<string, ClassInfo>();

function classInfo(object: ObjC.Object): ClassInfo {
  const key = (ObjC.api.object_getClass(object.handle) as NativePointer).toString();
  let info = classInfoCache.get(key);
  if (info === undefined) {
    let family: ObjectFamily = "other";
    let publicName: string | undefined;
    for (let cls: ObjC.Object | null = object.$class; cls !== null; cls = cls.$superClass) {
      const name = cls.$className;
      // e.g. `NSString` for `__NSCFString`, `NSTaggedPointerString` or `NSPathStore2`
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

// The text of an NSString, at most `maxItems` UTF-16 code units, ending with "..." if cut off. Only that much is
// copied out of the string.
export function nsStringValue(nsString: ObjC.Object, maxItems: number): string {
  const length = Number(nsString.length());
  return truncateString(String(length > maxItems ? nsString.substringToIndex_(maxItems + 1) : nsString), maxItems);
}

// The bytes of an NSData, at most `maxItems` of them
export function nsDataBytes(nsData: ObjC.Object, maxItems: number): [bytes: Uint8Array, truncated: boolean] {
  const length = Number(nsData.length());
  const readLength = Math.min(length, maxItems);
  const raw = readLength > 0 ? (nsData.bytes() as NativePointer).readByteArray(readLength) : null;
  return [raw === null ? new Uint8Array(0) : new Uint8Array(raw), length > readLength];
}

function description(object: ObjC.Object, maxItems: number): string {
  return truncateString(String(object), maxItems);
}

function numberValue(number: ObjC.Object): boolean | number | string {
  if (number.$className === "__NSCFBoolean") return Boolean(number.boolValue());
  // the bridge returns a `const char *` as a JS string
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
    // 64-bit integers beyond 2^53 stay decimal strings, like the 64-bit values of the other decoders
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

// An object as the DecodedValue of its public class, e.g. `{ type: "NSString", value: "abc" }`
export function decodeObject(object: ObjC.Object, settings: DecoderSettings): DecodedValue {
  if (object.$kind !== "instance") return { type: "Class", value: object.$className };
  const { family, publicName } = classInfo(object);
  const { maxItems } = settings;

  switch (family) {
    case "string":
      return { type: publicName, value: nsStringValue(object, maxItems) };
    case "data": {
      const [bytes, truncated] = nsDataBytes(object, maxItems);
      return { type: publicName, value: toHex(bytes) + (truncated ? "..." : "") };
    }
    case "number":
      return { type: publicName, value: numberValue(object) };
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
      // JSON objects only have string keys, so a key is its -description
      const entries: Record<string, unknown> = {};
      const limit = Math.min(count, maxItems);
      for (let i = 0; i < limit; i++) {
        const key: ObjC.Object | null = enumerator.nextObject();
        if (key === null) break;
        addEntry(entries, description(key, maxItems), decodeObjectOrNull(object.objectForKey_(key), entrySettings));
      }
      if (count > maxItems) addEntry(entries, "...", `[truncated at ${maxItems}]`);
      return { type: publicName, value: entries };
    }
    default:
      return { type: publicName, value: description(object, maxItems) };
  }
}

function decodeObjectOrNull(object: ObjC.Object | null, settings: DecoderSettings): DecodedValue {
  return object === null ? { type: "null", value: null } : decodeObject(object, settings);
}

// The declared type of an object (`id`, `NSString *`, ...) says little, so it is decoded by its runtime class. A
// value declared as `id` keeps that class, e.g. `{ type: "NSString", value: "abc" }`, like a Java `Object`.
export class ObjcObjectDecoder extends Decoder<NativePointer> {
  readonly decoderName = "ObjcObjectDecoder";
  readonly description =
    "Decodes an object by its class: NSString as a string, NSData as hex, NSNumber as a number, NSArray, NSSet and NSDictionary element by element, NSURL as its absolute string, anything else as its `-description`.";

  private readonly isUntyped = /^(id|instancetype)\b/.test(this.type.trim());

  decode(value: NativePointer): DecodedValue {
    if (value.isNull()) return { type: this.type, name: this.name, value: null };
    const decoded = decodeObject(new ObjC.Object(value), this.settings);
    return { type: this.type, name: this.name, value: this.isUntyped ? decoded : decoded.value };
  }
}

// `decoder: string`: an NSData as UTF-8 text (or ASCII with "."), any other object as its `-description`
export class ObjcDescriptionDecoder extends Decoder<NativePointer> {
  readonly decoderName = "ObjcDescriptionDecoder";
  readonly description = "Decodes an `NSData` as UTF-8 text and any other object as its `-description`, up to `maxItems` bytes or characters.";

  decode(value: NativePointer): DecodedValue {
    if (value.isNull()) return { type: this.type, name: this.name, value: null };
    const object = new ObjC.Object(value);
    if (classInfo(object).family === "data") {
      const [bytes, truncated] = nsDataBytes(object, this.settings.maxItems);
      const text = (truncated ? bytesToString(trimIncompleteUtf8Tail(bytes)) : bytesToString(bytes)) + (truncated ? "..." : "");
      return { type: this.type, name: this.name, value: text };
    }
    return { type: this.type, name: this.name, value: description(object, this.settings.maxItems) };
  }
}

// The bytes of an NSData, or the UTF-8 bytes of another object's -description, at most `limit` of them
function objectBytes(object: ObjC.Object, limit: number): [bytes: Uint8Array, truncated: boolean] {
  const { family } = classInfo(object);
  if (family === "data") return nsDataBytes(object, limit);
  const text: ObjC.Object | null = family === "string" ? object : object.description();
  if (text === null) return [new Uint8Array(0), false];
  // a UTF-16 code unit takes at least one UTF-8 byte, so `limit` of them cover `limit` bytes
  const cut = Number(text.length()) > limit;
  // lossy: a lone surrogate becomes `?` instead of failing the conversion
  const utf8 = (cut ? text.substringToIndex_(limit) : text).dataUsingEncoding_allowLossyConversion_(NS_UTF8_STRING_ENCODING, true);
  const [bytes, truncated] = nsDataBytes(utf8, limit);
  return [bytes, cut || truncated];
}

// `decoder: hex`: the bytes of an NSData, or the UTF-8 bytes of an NSString or another object's -description
export class ObjcHexDecoder extends Decoder<NativePointer> {
  readonly decoderName = "ObjcHexDecoder";
  readonly description =
    "Decodes the bytes of an NSData (or the UTF-8 of an NSString or another object's `-description`) as hex, up to `maxItems` bytes.";

  decode(value: NativePointer): DecodedValue {
    if (value.isNull()) return { type: this.type, name: this.name, value: null };
    const [bytes, truncated] = objectBytes(new ObjC.Object(value), this.settings.maxItems);
    return { type: this.type, name: this.name, value: toHex(bytes) + (truncated ? "..." : "") };
  }
}

// `decoder: base64`: Base64-decodes an NSString, or the text an NSData holds, like the decoders of the other platforms
export class ObjcBase64Decoder extends Decoder<NativePointer> {
  readonly decoderName = "ObjcBase64Decoder";
  readonly description =
    "Base64-decodes an NSString (or the text in an NSData), as text if the bytes are printable text, otherwise as hex, up to `maxItems` bytes.";

  decode(value: NativePointer): DecodedValue {
    if (value.isNull()) return { type: this.type, name: this.name, value: null };
    const { maxItems } = this.settings;
    const [bytes, truncated] = objectBytes(new ObjC.Object(value), base64ReadLimit(maxItems));
    return { type: this.type, name: this.name, value: decodeBase64Value(toUtf8(bytes), maxItems, truncated) };
  }
}

// A pointer to an object, e.g. an `NSError **` out parameter: the object it points to, decoded by its class
export class ObjcObjectPointerDecoder extends Decoder<NativePointer> {
  readonly decoderName = "ObjcObjectPointerDecoder";
  readonly description = "Decodes the object a pointer points to, e.g. the `NSError` of an `NSError **` out parameter.";

  decode(value: NativePointer): DecodedValue {
    if (value.isNull()) return { type: this.type, name: this.name, value: null };
    const object = value.readPointer();
    return { type: this.type, name: this.name, value: object.isNull() ? null : decodeObject(new ObjC.Object(object), this.settings) };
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

// Structs, unions and arrays passed by value: they take registers the type encoding doesn't describe the layout of
export class ObjcUnsupportedDecoder extends Decoder<NativePointer> {
  readonly decoderName = "ObjcUnsupportedDecoder";
  readonly description = "Used for values frooky can't decode, e.g. a struct passed by value.";

  decode(): DecodedValue {
    return { type: this.type, name: this.name, value: `[${this.type} not decoded]` };
  }
}
