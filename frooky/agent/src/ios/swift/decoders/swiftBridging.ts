import ObjC from "frida-objc-bridge";
import { TargetContextDescriptor, TargetModuleContextDescriptor, TargetTypeContextDescriptor } from "frida-swift-bridge/dist/abi/metadata.js";
import { ContextDescriptorKind } from "frida-swift-bridge/dist/abi/metadatavalues.js";
import { findSymbolWithPrefix } from "../swiftMethodSymbols";
import { castToAnyObject } from "../swiftRuntimeTypes";

// Values of Apple's structs as the Objective-C objects they bridge to, e.g. a `Foundation.URL` as its `NSURL`: the Swift
// runtime casts the value to AnyObject, which calls the type's `_bridgeToObjectiveC()`. A type without one would be
// boxed instead, so only a type whose module has that method is cast.

const KIND_LETTERS = new Map([
  [ContextDescriptorKind.Class, "C"],
  [ContextDescriptorKind.Struct, "V"],
  [ContextDescriptorKind.Enum, "O"],
]);

// guards against a corrupt parent chain; types are nested a few levels deep
const MAX_NESTING = 32;

// A type's mangled name from its descriptor, e.g. `10Foundation3URLV`, or undefined for a type in an extension or a
// private one, whose descriptor chain has other contexts
export function mangledTypeName(descriptor: NativePointer): string | undefined {
  const parts: string[] = [];
  let context: NativePointer | null = descriptor;
  for (let depth = 0; context && depth < MAX_NESTING; depth++) {
    const kind = new TargetContextDescriptor(context).getKind();
    if (kind === ContextDescriptorKind.Module) {
      const module = new TargetModuleContextDescriptor(context).name;
      const prefix = module === "Swift" ? "s" : module === "__C" ? "So" : `${module.length}${module}`;
      return [prefix, ...parts].join("");
    }
    const letter = KIND_LETTERS.get(kind);
    if (!letter) return undefined;
    const name = new TargetTypeContextDescriptor(context).name;
    if (!/^\w+$/.test(name)) return undefined;
    parts.unshift(`${name.length}${name}${letter}`);
    const parent: NativePointer | undefined = (new TargetContextDescriptor(context).parent as TargetContextDescriptor["parent"] | null)?.get();
    context = parent && !parent.isNull() ? parent.strip() : null;
  }
  return undefined;
}

const bridgingTypes = new Map<string, boolean>();

// Whether a type has `_bridgeToObjectiveC()`, e.g. `$s10Foundation3URLV19_bridgeToObjectiveCSo5NSURLCyF`, an export of
// the type's module
function bridges(descriptor: NativePointer): boolean {
  const key = descriptor.toString();
  if (!bridgingTypes.has(key)) {
    const mangled = mangledTypeName(descriptor);
    const module = Process.findModuleByAddress(descriptor);
    bridgingTypes.set(
      key,
      mangled !== undefined && module !== null && findSymbolWithPrefix(module, `$s${mangled}19_bridgeToObjectiveC`) !== undefined,
    );
  }
  return bridgingTypes.get(key)!;
}

// The object the value of the struct or enum of `metadata` at `value` bridges to, given to `use`, or undefined if its
// type doesn't bridge. The value stays as it is; the object is released after `use`.
export function bridgedObject<T>(metadata: NativePointer, value: NativePointer, use: (object: ObjC.Object) => T): T | undefined {
  if (!ObjC.available || !bridges(metadata.add(Process.pointerSize).readPointer().strip())) return undefined;
  const handle = castToAnyObject(value, metadata);
  if (handle === null || handle.isNull()) return undefined;
  const object = new ObjC.Object(handle);
  try {
    return use(object);
  } finally {
    object.release();
  }
}
