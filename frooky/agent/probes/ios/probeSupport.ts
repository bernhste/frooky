import { tryDemangleSymbol } from "frida-swift-bridge/dist/lib/symbols.js";
import { loadedTypeDescriptors, qualifiedTypeName, SwiftTypeDescriptor } from "../../src/ios/swift/swiftBridgeWorkarounds";

// What the catalog and the special cases of the Swift ABI probe share: the app's types and functions

// the type whose loading tells that the app's Swift types are loaded, see `appTypesLoaded()`
const APP_TYPE = "MASTestApp.MastgSwiftApis";

// read once the app's types are loaded
let descriptorsByName: Map<string, SwiftTypeDescriptor> | undefined;

function loadedDescriptorsByName(): Map<string, SwiftTypeDescriptor> {
  return new Map(loadedTypeDescriptors().map((descriptor) => [qualifiedTypeName(descriptor) ?? descriptor.getFullTypeName(), descriptor]));
}

// Whether the app's Swift types are loaded: a spawned app loads them while it starts
export function appTypesLoaded(): boolean {
  if (descriptorsByName?.has(APP_TYPE)) return true;
  descriptorsByName = loadedDescriptorsByName();
  return descriptorsByName.has(APP_TYPE);
}

export function typeDescriptor(qualifiedName: string): SwiftTypeDescriptor | undefined {
  descriptorsByName ??= loadedDescriptorsByName();
  return descriptorsByName.get(qualifiedName);
}

// the module that defines a type, e.g. the app's for `MASTestApp.MastgSwiftApis`
export function moduleOfType(qualifiedName: string): Module {
  const descriptor = typeDescriptor(qualifiedName);
  if (!descriptor) throw new Error(`No loaded Swift type ${qualifiedName}`);
  return Process.getModuleByAddress(descriptor.handle);
}

export type FoundFunction = { module: string; source: string; mangled: string; demangled: string; address: NativePointer };

// The functions of `module` whose demangled name, without `static `, starts with `prefix`, from its symbol table and its
// exports. `identifier`, e.g. `4Date`, is in their mangled names: a cheap check before demangling.
export function findFunctions(module: Module, identifier: string, prefix: string): FoundFunction[] {
  const found = new Map<string, FoundFunction>();
  const sources: [string, { name: string; address: NativePointer }[]][] = [
    ["symbol table", module.enumerateSymbols()],
    ["exports", module.enumerateExports().filter((exported) => exported.type === "function")],
  ];
  for (const [source, entries] of sources) {
    for (const { name, address } of entries) {
      if (!name.includes(identifier)) continue;
      const demangled = tryDemangleSymbol(name);
      if (!demangled || !demangled.replace(/^static /, "").startsWith(prefix)) continue;
      const existing = found.get(address.toString());
      if (existing) {
        if (!existing.source.includes(source)) existing.source += ` and ${source}`;
        continue;
      }
      found.set(address.toString(), { module: module.name, source, mangled: name, demangled, address });
    }
  }
  return [...found.values()];
}

// The address of the symbol of `module` with this demangled name, e.g. `type metadata for Foundation.Data` or
// `protocol witness table for Foundation.Data : Foundation.DataProtocol in Foundation`, from its symbol table and its
// exports. `identifier` is in its mangled name, as for findFunctions().
export function findSymbol(module: Module, identifier: string, demangledName: string): NativePointer | null {
  for (const { name, address } of [...module.enumerateSymbols(), ...module.enumerateExports()]) {
    if (name.includes(identifier) && tryDemangleSymbol(name) === demangledName) return address;
  }
  return null;
}

// The type's own name as a mangled symbol has it, prefixed with its length, e.g. `3MD5` for `CryptoKit.Insecure.MD5`
export function mangledIdentifier(qualifiedName: string): string {
  const name = qualifiedName.slice(qualifiedName.lastIndexOf(".") + 1);
  return `${name.length}${name}`;
}

// The function `static <type>.<name>() -> Swift.Int` of the target app, e.g. `MASTestApp.MastgSwiftApis.callDate()`
export function appCaller(type: string, name: string): () => number {
  // findFunctions() compares the demangled name without `static `
  const demangled = `${type}.${name}() -> Swift.Int`;
  const [caller] = findFunctions(moduleOfType(type), mangledIdentifier(type), demangled);
  if (!caller) throw new Error(`No function ${demangled} in the target app`);
  const call = new NativeFunction(caller.address, "int64", []);
  return () => call().toNumber();
}

// The bytes at `address` as hex, e.g. of the result a function wrote to the address it got in x8, or why there are none.
// Reads without Process.findRangeByAddress(), which doesn't find the thread stacks in the iOS Simulator.
export function bytesAt(address: NativePointer, length: number): string {
  try {
    return [...new Uint8Array(address.readByteArray(length)!)].map((byte) => byte.toString(16).padStart(2, "0")).join(" ");
  } catch (e) {
    return String(e);
  }
}
