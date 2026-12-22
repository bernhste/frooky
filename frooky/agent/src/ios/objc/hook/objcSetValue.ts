import ObjC from "frida-objc-bridge";
import { bitsFromNumber } from "../../../gum/nativeFloatArgs";
import type { SetValue } from "../../../shared/frookySettings";
import {
  integerBits,
  isSetBytes,
  isSetMap,
  isSetNumber,
  setBytes,
  setInteger,
  setNotSupported,
  setNumber,
  wholeNumber,
} from "../../../shared/hook/setValue";
import { bytesSource, utf8WithTerminator } from "../../../native/hook/nativeSetValue";

// What a `set` writes: a pointer or the bits of an integer, or a number for a floating-point value.
export type ObjcSetValue = { bits: NativePointer } | { float: number };

// Gives the value for one call.
export type ObjcSetSource = () => ObjcSetValue;

// The class of a type such as `NSArray<NSString *> *`, or undefined for `id` and for a name without a `*`, which can be a
// typedef such as `NSNotificationName`.
function classNameOf(type: string): string | undefined {
  return /^(?:const\s+)?(\w+)\s*(?:<.*>)?\s*\*$/.exec(type.trim())?.[1];
}

function objectSource(encodedType: string, declaredType: string, set: SetValue): ObjcSetSource {
  if (set === null) return () => ({ bits: NULL });
  if (encodedType === "Class") throw setNotSupported(declaredType, set, "frooky can only set it to '~' (nil)");
  const className = classNameOf(declaredType) ?? classNameOf(encodedType);
  const build = () => objectOfClass(className, declaredType, set);
  const object = build();
  // The app may change a mutable object, so each call gets a new one that these changes don't carry over from.
  if (Array.isArray(set) || isSetMap(set) || className?.startsWith("NSMutable")) return () => ({ bits: build().handle });
  // Built once and used for all calls, so frooky retains it for the lifetime of the process.
  object.retain();
  return () => ({ bits: object.handle });
}

// Returns an autoreleased object.
function objectOfClass(className: string | undefined, declaredType: string, set: SetValue): ObjC.Object {
  let object = objectValue(set, declaredType);
  if (className === undefined) return object;
  // Always a copy: the class of an NSString can inherit from NSMutableString and throw when the app changes it.
  if (className.startsWith("NSMutable") && (typeof set === "string" || isSetBytes(set))) object = object.mutableCopy().autorelease();
  const objcClass = ObjC.classes[className];
  if (!objcClass || !object.isKindOfClass_(objcClass)) {
    throw setNotSupported(declaredType, set, `the value would be an ${kindOf(set)}, not an object of ${className}`);
  }
  return object;
}

function kindOf(set: SetValue): string {
  if (typeof set === "string") return "NSString";
  if (Array.isArray(set)) return "NSArray";
  if (isSetBytes(set)) return "NSData";
  return isSetMap(set) ? "NSDictionary" : "NSNumber";
}

function pointerSource(bytes: Uint8Array): ObjcSetSource {
  const bits = bytesSource(bytes);
  return () => ({ bits: bits() });
}

function nsString(text: string): ObjC.Object {
  return ObjC.classes.NSString.stringWithUTF8String_(Memory.allocUtf8String(text));
}

function nsNumber(declaredType: string, set: SetValue): ObjC.Object {
  const { NSNumber } = ObjC.classes;
  const integer = wholeNumber(set);
  if (integer === undefined) return NSNumber.numberWithDouble_(set);
  if (integer >= 1n << 63n) return NSNumber.numberWithUnsignedLongLong_(uint64(setInteger(declaredType, set, 64, false).toString()));
  return NSNumber.numberWithLongLong_(int64(setInteger(declaredType, set, 64, true).toString()));
}

// Returns an autoreleased object.
function objectValue(set: SetValue, declaredType: string): ObjC.Object {
  // A collection that gets nil throws an exception, which ends the app.
  if (set === null) throw setNotSupported(declaredType, set, "a list or map can't contain nil");
  if (typeof set === "string") return nsString(set);
  if (isSetNumber(set)) return nsNumber(declaredType, set);
  if (typeof set === "boolean") return ObjC.classes.NSNumber.numberWithBool_(set ? 1 : 0);
  if (isSetBytes(set)) {
    const bytes = setBytes(set);
    const buffer = Memory.alloc(Math.max(bytes.length, 1));
    buffer.writeByteArray(Array.from(bytes));
    return ObjC.classes.NSData.dataWithBytes_length_(buffer, bytes.length);
  }
  if (Array.isArray(set)) {
    const array = ObjC.classes.NSMutableArray.array();
    for (const element of set) array.addObject_(objectValue(element, declaredType));
    return array;
  }
  const dictionary = ObjC.classes.NSMutableDictionary.dictionary();
  for (const [key, value] of Object.entries(set)) dictionary.setObject_forKey_(objectValue(value, declaredType), nsString(key));
  return dictionary;
}

const SIGNED_INTEGER_BITS: Record<string, number> = { char: 8, short: 16, int: 32, long: 64, "long long": 64, NSInteger: 64 };

const UNSIGNED_INTEGER_BITS: Record<string, number> = {
  ...{ "unsigned char": 8, "unsigned short": 16, "unsigned int": 32 },
  ...{ "unsigned long": 64, "unsigned long long": 64, NSUInteger: 64 },
};

const FLOAT_NAMES = new Set(["float", "double", "CGFloat"]);

// `objcTypeNameFromEncoding()` names an object type `id`, `Class`, `block` or e.g. `NSString *`.
function isObjectType(type: string): boolean {
  if (type === "id" || type === "Class") return true;
  return type.endsWith(" *") && /^[A-Z]/.test(type);
}

// Builds the value for a parameter or return value of an Objective-C method, by the name of its type.
export function objcSetSource(type: string, declaredType: string, set: SetValue): ObjcSetSource {
  if (isObjectType(type)) return objectSource(type, declaredType, set);
  if (type.endsWith("*") && typeof set === "string") return pointerSource(utf8WithTerminator(set));
  if (type.endsWith("*") && isSetBytes(set)) return pointerSource(setBytes(set));
  const value = plainValue(type, declaredType, set);
  return () => value;
}

function plainValue(type: string, declaredType: string, set: SetValue): ObjcSetValue {
  if (type === "void") throw setNotSupported(declaredType, set, "the method has no return value");
  if (type === "block" && set !== null) throw setNotSupported(declaredType, set, "frooky can't build a block");
  if (type === "block" || type.endsWith("*")) {
    if (set === null) return { bits: NULL };
    throw setNotSupported(declaredType, set, "a pointer takes text, bytes or '~' (NULL)");
  }
  if (FLOAT_NAMES.has(type)) return { float: setNumber(declaredType, set) };
  if (type === "BOOL" && typeof set !== "boolean") throw setNotSupported(declaredType, set, "needs true or false");
  const signed = type in SIGNED_INTEGER_BITS;
  const integerSize = signed ? SIGNED_INTEGER_BITS[type] : UNSIGNED_INTEGER_BITS[type];
  if (type !== "BOOL" && integerSize === undefined) {
    throw setNotSupported(declaredType, set, `frooky can't set a value of the type '${type}'`);
  }
  if (typeof set === "boolean") return { bits: ptr(set ? 1 : 0) };
  return { bits: integerBits(setInteger(declaredType, set, integerSize, signed)) };
}

export function objcSetBits(value: ObjcSetValue, byteLength: 4 | 8): NativePointer {
  return "bits" in value ? value.bits : bitsFromNumber(value.float, byteLength);
}

// What the swizzler passes to the original implementation: the representation of the callback type of that slot, because
// Frida rejects a number where the callback declares a pointer.
export function objcSwizzleValue(value: ObjcSetValue, slotType: NativeCallbackArgumentType | NativeFunctionReturnType): NativePointer | number {
  if ("float" in value) return slotType === "pointer" ? objcSetBits(value, 8) : value.float;
  if (slotType === "pointer") return value.bits;
  // Not toUInt32(), which needs a value that fits.
  const bits = Number(BigInt.asUintN(32, BigInt(value.bits.toString())));
  if (slotType === "uint8") return bits & 0xff;
  if (slotType === "uint16") return bits & 0xffff;
  return bits;
}
