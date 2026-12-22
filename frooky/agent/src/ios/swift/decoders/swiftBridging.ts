import ObjC from "frida-objc-bridge";
import type { CallResult, SwiftObject, SwiftValue, SwiftValueObject } from "frida-swift-bridge";
import Swift, { isSwiftObject } from "frida-swift-bridge";
import {
  asSwiftObject,
  enumerateFields,
  enumerateInstanceFields,
  enumerateTupleElements,
  fieldTypeIn,
  Metadata,
  MetadataKind,
  metadataOf,
  resolveType,
  setEnumTag,
  ValueInstance,
  writeValue,
} from "frida-swift-bridge/abi";

// `isSwiftObject()` only accepts a `CallResult`, not the `unknown` values of hook callbacks.
export function isSwiftBridgeObject(value: unknown): value is SwiftObject {
  return isSwiftObject(value as CallResult);
}

// These can become objects too, but C structs then show less (an NSValue) than by their fields.
const DECODED_AS_SWIFT = /^(__C|CoreFoundation|CoreGraphics|Swift)\./;
const bridgingByType = new Map<string, boolean>();

// The descriptor of `Swift._ObjectiveCBridgeable`.
const OBJC_BRIDGEABLE_PROTOCOL = "$ss21_ObjectiveCBridgeableMp";
const BRIDGE_ANYTHING_SYMBOL = "$ss27_bridgeAnythingToObjectiveCyyXlxlF";
const STRING_CSTRING_INIT_SYMBOL = "$sSS7cStringSSSPys5UInt8VG_tcfC";
const ALLOCATE_ARRAY_SYMBOL = "$ss27_allocateUninitializedArrayySayxG_BptBwlF";

let bridgeAnythingFn: NativeFunction<NativePointer, [NativePointerValue, NativePointerValue]> | null | undefined;
let stringInitFn: NativeFunction<[UInt64, NativePointer], [NativePointerValue]> | null | undefined;
let allocateArrayFn: NativeFunction<[NativePointer, NativePointer], [number | UInt64, NativePointerValue]> | null | undefined;

let objcRelease: NativeFunction<void, [NativePointerValue]> | undefined;

function releaseObject(object: NativePointer): void {
  objcRelease ??= new NativeFunction(Module.getGlobalExportByName("objc_release"), "void", ["pointer"]);
  objcRelease(object);
}

function findSwiftExport(symbol: string): NativePointer | null {
  return Module.findGlobalExportByName(symbol) ?? Module.findGlobalExportByName(`_${symbol}`);
}

function getBridgeAnythingFn(): NativeFunction<NativePointer, [NativePointerValue, NativePointerValue]> | null {
  if (bridgeAnythingFn !== undefined) return bridgeAnythingFn;
  const sym = findSwiftExport(BRIDGE_ANYTHING_SYMBOL);
  bridgeAnythingFn = sym ? new NativeFunction(sym, "pointer", ["pointer", "pointer"]) : null;
  return bridgeAnythingFn;
}

function getStringInitFn(): NativeFunction<[UInt64, NativePointer], [NativePointerValue]> | null {
  if (stringInitFn !== undefined) return stringInitFn;
  const sym = findSwiftExport(STRING_CSTRING_INIT_SYMBOL);
  stringInitFn = sym ? new NativeFunction(sym, ["uint64", "pointer"], ["pointer"]) : null;
  return stringInitFn;
}

function getAllocateArrayFn(): NativeFunction<[NativePointer, NativePointer], [number | UInt64, NativePointerValue]> | null {
  if (allocateArrayFn !== undefined) return allocateArrayFn;
  const sym = findSwiftExport(ALLOCATE_ARRAY_SYMBOL);
  allocateArrayFn = sym ? new NativeFunction(sym, ["pointer", "pointer"], ["size_t", "pointer"]) : null;
  return allocateArrayFn;
}

let conformsToProtocol: NativeFunction<NativePointer, [NativePointerValue, NativePointerValue]> | undefined;

// Hooks need this while they are installed: a search of the type's methods takes up to 100 ms per type.
function conformsToObjcBridgeable(metadata: Metadata): boolean {
  conformsToProtocol ??= new NativeFunction(Module.getGlobalExportByName("swift_conformsToProtocol"), "pointer", ["pointer", "pointer"]);
  return !conformsToProtocol(metadata.handle, Module.getGlobalExportByName(OBJC_BRIDGEABLE_PROTOCOL)).isNull();
}

export function typeBridgesToObjc(typeName: string): boolean {
  if (!typeName || DECODED_AS_SWIFT.test(typeName)) return false;
  let result = bridgingByType.get(typeName);
  if (result === undefined) {
    try {
      const type = Swift.type(typeName);
      result = type !== null && conformsToObjcBridgeable(metadataOf(type));
    } catch {
      result = false;
    }
    bridgingByType.set(typeName, result);
  }
  return result;
}

// Uses libswiftCore's C-ABI `_bridgeAnythingToObjectiveC` (+1 return) instead of `$call("_bridgeToObjectiveC")`,
// which emits an executable JIT trampoline that faults when `Process.codeSigningPolicy === "required"`.
export function bridgedObject<T>(value: SwiftValueObject, use: (object: NativePointer) => T): T | undefined {
  if (!ObjC.available || !typeBridgesToObjc(value.$type.name)) return undefined;
  try {
    const bridgeFn = getBridgeAnythingFn();
    if (!bridgeFn) return undefined;
    const object = bridgeFn(value.$handle, metadataOf(value.$type).handle);
    if (object.isNull()) return undefined;
    try {
      return use(object);
    } finally {
      releaseObject(object);
    }
  } catch {
    return undefined;
  }
}

// Writes a Swift value into `dest` without `frida-swift-bridge`'s `makeSwiftNativeFunction` JIT trampolines.
function writeSwiftValue(metadata: Metadata, dest: NativePointer, value: SwiftValue): void {
  if (metadata.kind === MetadataKind.Tuple) {
    [...enumerateTupleElements(metadata)].forEach((element, i) => {
      writeSwiftValue(element.type, dest.add(element.offset), (value as SwiftValue[])[i]);
    });
    return;
  }
  if (metadata.kind === MetadataKind.Struct) {
    const name = metadata.description.fullTypeName ?? "";
    if (name === "Swift.String" && typeof value === "string") {
      const initStr = getStringInitFn();
      if (!initStr) throw new Error("Swift.String.init(cString:) not found");
      const utf8 = Memory.allocUtf8String(value);
      const [w0, w1] = initStr(utf8);
      dest.writeU64(w0);
      dest.add(Process.pointerSize).writePointer(w1);
      return;
    }
    if (name === "Swift.Array" && Array.isArray(value)) {
      const allocArr = getAllocateArrayFn();
      if (!allocArr) throw new Error("_allocateUninitializedArray not found");
      const element = new Metadata(metadata.genericArguments.readPointer());
      const stride = element.typeLayout.stride;
      const [storageObj, elementsPtr] = allocArr(value.length, element.handle);
      for (let i = 0; i < value.length; i++) {
        writeSwiftValue(element, elementsPtr.add(i * stride), value[i]);
      }
      dest.writePointer(storageObj);
      return;
    }
    if (value !== null && typeof value === "object" && !(value instanceof NativePointer) && !(value instanceof Int64) && !(value instanceof UInt64)) {
      const fields = value as Record<string, SwiftValue>;
      const descriptors = [...enumerateFields(metadata.description)];
      const instanceFields = [...enumerateInstanceFields(metadata, dest)];
      if (descriptors.length > 0 && descriptors.length === instanceFields.length && descriptors.every((f) => f.name in fields)) {
        for (let i = 0; i < descriptors.length; i++) {
          const fieldType = fieldTypeIn(metadata, descriptors[i]);
          if (!fieldType) throw new Error(`Unresolved field type for ${descriptors[i].name}`);
          writeSwiftValue(fieldType, instanceFields[i].address, fields[descriptors[i].name]);
        }
        return;
      }
    }
  }
  if (metadata.kind === MetadataKind.Enum || metadata.kind === MetadataKind.Optional) {
    let caseName: string;
    let payload: SwiftValue | undefined;
    if (metadata.kind === MetadataKind.Optional && value === null) {
      caseName = "none";
    } else if (typeof value === "string") {
      caseName = value;
    } else if (value !== null && typeof value === "object") {
      const entries = Object.entries(value as Record<string, SwiftValue>);
      if (entries.length !== 1) throw new Error("Invalid enum value");
      [caseName, payload] = entries[0];
    } else {
      throw new Error("Invalid enum value");
    }
    const cases = [...enumerateFields(metadata.description)];
    const tag = cases.findIndex((c) => c.name === caseName);
    if (tag === -1) throw new Error(`Unknown enum case ${caseName}`);
    const field = cases[tag];
    if (field.mangledTypeName !== null) {
      const payloadType = fieldTypeIn(metadata, field);
      if (!payloadType) throw new Error(`Unresolved payload type for case ${caseName}`);
      writeSwiftValue(payloadType, dest, payload as SwiftValue);
    }
    setEnumTag(metadata, dest, tag);
    return;
  }
  writeValue(metadata, dest, value);
}

export function instanceFromJSNoJit(metadata: Metadata, value: SwiftValue): ValueInstance {
  const storage = Memory.alloc(Math.max(metadata.typeLayout.stride, Process.pointerSize));
  writeSwiftValue(metadata, storage, value);
  return ValueInstance.adopt(metadata, storage);
}

export function bridgedSnapshotFields<T>(typeName: string, fields: Record<string, unknown>, use: (object: NativePointer) => T): T | undefined {
  if (!ObjC.available || !typeBridgesToObjc(typeName)) return undefined;
  return withReconstructedSwiftStruct(typeName, fields, (value) => bridgedObject(value, use));
}

// The bridge copies a struct whose fields are only `String`s and primitives (e.g. `Foundation.URLQueryItem`) out into
// a plain field object; rebuild it as a value to call its methods.
function withReconstructedSwiftStruct<T>(typeName: string, fields: Record<string, unknown>, use: (value: SwiftValueObject) => T): T | undefined {
  try {
    const metadata = resolveType(typeName);
    if (!metadata || metadata.kind !== MetadataKind.Struct) return undefined;
    const instance = instanceFromJSNoJit(metadata, fields as SwiftValue);
    try {
      return use(asSwiftObject(instance));
    } finally {
      instance.dispose();
    }
  } catch {
    return undefined;
  }
}
