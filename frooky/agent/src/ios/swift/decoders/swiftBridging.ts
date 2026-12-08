import ObjC from "frida-objc-bridge";
import Swift, { SwiftValueObject } from "frida-swift-bridge";
import { isSwiftBridgeObject, withReconstructedSwiftStruct } from "../swiftBridgeWorkarounds";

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
