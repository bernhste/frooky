import ObjC from "frida-objc-bridge";
import Swift, { CallResult, isSwiftObject, SwiftObject, SwiftValue, SwiftValueObject } from "frida-swift-bridge";
import { asSwiftObject, MetadataKind, resolveType, ValueInstance } from "frida-swift-bridge/abi";

// `isSwiftObject()` only accepts a `CallResult`, not the `unknown` values of hook callbacks.
export function isSwiftBridgeObject(value: unknown): value is SwiftObject {
  return isSwiftObject(value as CallResult);
}

const CONTAINER_PREFIXES = ["Swift.Array", "Swift.ContiguousArray", "Swift.Set", "Swift.Dictionary", "Swift.String"];
const bridgingByType = new Map<string, boolean>();

export function typeBridgesToObjc(typeName: string): boolean {
  if (!typeName || CONTAINER_PREFIXES.some((prefix) => typeName === prefix || typeName.startsWith(`${prefix}<`))) return false;
  let result = bridgingByType.get(typeName);
  if (result === undefined) {
    try {
      result = Swift.type(typeName)?.$type.instanceMethods().includes("_bridgeToObjectiveC()") ?? false;
    } catch {
      result = false;
    }
    bridgingByType.set(typeName, result);
  }
  return result;
}

// Calls _bridgeToObjectiveC() (+1 return) only on types that declare it so non-bridged structs aren't boxed into _SwiftValue.
export function bridgedObject<T>(value: SwiftValueObject, use: (object: ObjC.Object) => T): T | undefined {
  if (!ObjC.available || !typeBridgesToObjc(value.$type.name)) return undefined;
  try {
    const bridged = value.$call("_bridgeToObjectiveC");
    const handle = bridged instanceof NativePointer ? bridged : isSwiftBridgeObject(bridged) ? bridged.$handle : null;
    if (handle === null || handle.isNull()) return undefined;
    const object = new ObjC.Object(handle);
    try {
      return use(object);
    } finally {
      object.release();
    }
  } catch {
    return undefined;
  }
}

export function bridgedSnapshotFields<T>(typeName: string, fields: Record<string, unknown>, use: (object: ObjC.Object) => T): T | undefined {
  if (!ObjC.available || !typeBridgesToObjc(typeName)) return undefined;
  return withReconstructedSwiftStruct(typeName, fields, (value) => bridgedObject(value, use));
}

// The bridge copies a struct whose fields are only `String`s and primitives (e.g. `Foundation.URLQueryItem`) out into
// a plain field object; rebuild it as a value to call its methods.
function withReconstructedSwiftStruct<T>(typeName: string, fields: Record<string, unknown>, use: (value: SwiftValueObject) => T): T | undefined {
  try {
    const metadata = resolveType(typeName);
    if (!metadata || metadata.kind !== MetadataKind.Struct) return undefined;
    const instance = ValueInstance.fromJS(metadata, fields as SwiftValue);
    try {
      return use(asSwiftObject(instance));
    } finally {
      instance.dispose();
    }
  } catch {
    return undefined;
  }
}
