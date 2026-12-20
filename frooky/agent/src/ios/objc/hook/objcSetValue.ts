import ObjC from "frida-objc-bridge";
import { SetValue } from "../../../shared/frookySettings";
import { isSetBytes, isSetMap, setBytes, setNotSupported } from "../../../shared/hook/setValue";
import { allocateBytes, utf8WithTerminator } from "../../../native/hook/nativeSetValue";

// What a `set` writes: a pointer for an object, or a number for a value passed in a register.
export type ObjcSetValue = { pointer: NativePointer; isFloat?: false } | { number: number; isFloat: boolean };

// The value is built once, when the hook is installed, and the app may get it at any later call: frooky retains it for
// the lifetime of the process, because the objects of the class methods are autoreleased.
function retained(object: ObjC.Object): NativePointer {
  return object.retain().handle;
}

// Memory of frooky's own, kept for the lifetime of the process, as the app may use the pointer after the call.
const retainedBuffers: NativePointer[] = [];

function retainedBytes(bytes: Uint8Array): NativePointer {
  const buffer = allocateBytes(bytes);
  retainedBuffers.push(buffer);
  return buffer;
}

function objectValue(set: SetValue, declaredType: string): NativePointer {
  if (set === null) return NULL;
  if (typeof set === "string") return retained(ObjC.classes.NSString.stringWithUTF8String_(Memory.allocUtf8String(set)));
  if (typeof set === "number") {
    const number = Number.isInteger(set) ? ObjC.classes.NSNumber.numberWithLongLong_(set) : ObjC.classes.NSNumber.numberWithDouble_(set);
    return retained(number);
  }
  if (typeof set === "boolean") return retained(ObjC.classes.NSNumber.numberWithBool_(set ? 1 : 0));
  if (isSetBytes(set)) {
    const bytes = setBytes(set);
    const buffer = Memory.alloc(Math.max(bytes.length, 1));
    buffer.writeByteArray(Array.from(bytes));
    return retained(ObjC.classes.NSData.dataWithBytes_length_(buffer, bytes.length));
  }
  if (Array.isArray(set)) {
    const array = ObjC.classes.NSMutableArray.array();
    for (const element of set) array.addObject_(objectValue(element, declaredType));
    return retained(array);
  }
  if (isSetMap(set)) {
    const dictionary = ObjC.classes.NSMutableDictionary.dictionary();
    for (const [key, value] of Object.entries(set)) {
      dictionary.setObject_forKey_(objectValue(value, declaredType), objectValue(key, declaredType));
    }
    return retained(dictionary);
  }
  throw setNotSupported(declaredType, set, "frooky can't build this value");
}

const SIGNED_INTEGERS: Record<string, [number, number]> = {
  char: [-128, 127],
  short: [-32768, 32767],
  int: [-2147483648, 2147483647],
};

const UNSIGNED_INTEGERS: Record<string, number> = {
  "unsigned char": 255,
  "unsigned short": 65535,
  "unsigned int": 4294967295,
};

const INTEGER_NAMES = new Set([
  ...["char", "short", "int", "long", "long long", "NSInteger"],
  ...["unsigned char", "unsigned short", "unsigned int", "unsigned long", "unsigned long long", "NSUInteger"],
]);

const FLOAT_NAMES = new Set(["float", "double", "CGFloat"]);

// `objcTypeNameFromEncoding()` names an object type `id`, `Class`, `block` or e.g. `NSString *`.
function isObjectType(type: string): boolean {
  if (type === "id" || type === "Class") return true;
  return type.endsWith(" *") && /^[A-Z]/.test(type);
}

// Builds the value for a parameter or return value of an Objective-C method, by the name of its type.
export function objcSetValue(type: string, declaredType: string, set: SetValue): ObjcSetValue {
  if (type === "void") throw setNotSupported(declaredType, set, "the method has no return value");
  if (type === "block") throw setNotSupported(declaredType, set, "frooky can't build a block");
  if (isObjectType(type)) return { pointer: objectValue(set, declaredType) };
  if (type.endsWith("*")) {
    if (set === null) return { pointer: NULL };
    if (typeof set === "string") return { pointer: retainedBytes(utf8WithTerminator(set)) };
    if (isSetBytes(set)) return { pointer: retainedBytes(setBytes(set)) };
    throw setNotSupported(declaredType, set, "a pointer takes text, bytes or '~' (NULL)");
  }
  if (FLOAT_NAMES.has(type)) {
    if (typeof set !== "number") throw setNotSupported(declaredType, set, "needs a number");
    return { number: set, isFloat: true };
  }
  if (type === "BOOL") {
    if (typeof set !== "boolean") throw setNotSupported(declaredType, set, "needs true or false");
    return { number: set ? 1 : 0, isFloat: false };
  }
  if (INTEGER_NAMES.has(type)) {
    if (typeof set === "boolean") return { number: set ? 1 : 0, isFloat: false };
    if (typeof set !== "number") throw setNotSupported(declaredType, set, "needs a number");
    if (!Number.isInteger(set)) throw setNotSupported(declaredType, set, "needs a whole number");
    const signed = SIGNED_INTEGERS[type];
    if (signed && (set < signed[0] || set > signed[1])) throw setNotSupported(declaredType, set, `is out of the range ${signed[0]} to ${signed[1]}`);
    const unsignedMax = UNSIGNED_INTEGERS[type];
    if (unsignedMax !== undefined && (set < 0 || set > unsignedMax)) {
      throw setNotSupported(declaredType, set, `is out of the range 0 to ${unsignedMax}`);
    }
    return { number: set, isFloat: false };
  }
  throw setNotSupported(declaredType, set, `frooky can't set a value of the type '${type}'`);
}

export function objcSetBits(value: ObjcSetValue, byteLength: 4 | 8): NativePointer {
  if ("pointer" in value) return value.pointer;
  if (!value.isFloat) return value.number < 0 ? new NativePointer(int64(value.number)) : new NativePointer(uint64(value.number));
  const scratch = Memory.alloc(8);
  if (byteLength === 4) {
    scratch.writeFloat(value.number);
    return ptr(scratch.readU32());
  }
  scratch.writeDouble(value.number);
  return new NativePointer(scratch.readU64());
}

// What the swizzler passes to the original implementation: the representation of the callback type of that slot, because
// Frida rejects a number where the callback declares a pointer.
export function objcSwizzleValue(value: ObjcSetValue, slotType: NativeCallbackArgumentType | NativeFunctionReturnType): NativePointer | number {
  if (slotType === "float" || slotType === "double") return "pointer" in value ? value.pointer.toUInt32() : value.number;
  if (slotType === "pointer") return objcSetBits(value, 8);
  if ("pointer" in value) return value.pointer.toUInt32();
  const bits = objcSetBits(value, 4);
  if (slotType === "uint8") return bits.toUInt32() & 0xff;
  if (slotType === "uint16") return bits.toUInt32() & 0xffff;
  return bits.toUInt32() >>> 0;
}
