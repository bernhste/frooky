import ObjC from "frida-objc-bridge";
import { findCachedModuleByAddress } from "../../../native/cachedModuleMap";
import { findSymbolWithPrefix } from "../swiftMethodSymbols";
import { castToAnyObject, mangledTypeName } from "../swiftRuntimeTypes";

// Bridges Apple value types to Objective-C via swift_bridgeObject casting; only types exporting _bridgeToObjectiveC() are cast so others aren't boxed.

const bridgingByMetadata = new Map<string, boolean>();

function bridges(metadata: NativePointer): boolean {
  const key = metadata.toString();
  let result = bridgingByMetadata.get(key);
  if (result === undefined) {
    const descriptor = metadata.add(Process.pointerSize).readPointer().strip();
    const mangled = mangledTypeName(descriptor);
    const module = findCachedModuleByAddress(descriptor);
    result = mangled !== undefined && module !== null && findSymbolWithPrefix(module, `$s${mangled}19_bridgeToObjectiveC`) !== undefined;
    bridgingByMetadata.set(key, result);
  }
  return result;
}

export function bridgedObject<T>(metadata: NativePointer, value: NativePointer, use: (object: ObjC.Object) => T): T | undefined {
  if (!ObjC.available || !bridges(metadata)) return undefined;
  const handle = castToAnyObject(value, metadata);
  if (handle === null || handle.isNull()) return undefined;
  const object = new ObjC.Object(handle);
  try {
    return use(object);
  } finally {
    object.release();
  }
}
