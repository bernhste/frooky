import ObjC from "frida-objc-bridge";
import { findCachedModuleByAddress } from "../../../native/cachedModuleMap";
import { findSymbolWithPrefix } from "../swiftMethodSymbols";
import { castToAnyObject, mangledTypeName } from "../swiftRuntimeTypes";

// Values of Apple's structs as the Objective-C objects they bridge to, e.g. a `Foundation.URL` as its `NSURL`: the Swift
// runtime casts the value to AnyObject, which calls the type's `_bridgeToObjectiveC()`. A type without one would be
// boxed instead, so only a type whose module has that method is cast.

const bridgingByMetadata = new Map<string, boolean>();

// Whether the type of `metadata` has `_bridgeToObjectiveC()`, e.g. `$s10Foundation3URLV19_bridgeToObjectiveCSo5NSURLCyF`,
// an export of the type's module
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

// The object the value of the struct or enum of `metadata` at `value` bridges to, given to `use`, or undefined if its
// type doesn't bridge. The value stays as it is; the object is released after `use`.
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
