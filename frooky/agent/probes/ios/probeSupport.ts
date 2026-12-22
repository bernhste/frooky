import Swift from "frida-swift-bridge";
import type { ContextDescriptor } from "frida-swift-bridge/abi";
import { descriptorOf } from "frida-swift-bridge/abi";

// Shared helpers for the Swift ABI probe catalog and special cases.

const APP_TYPE = "MASTestApp.MastgSwiftApis";

let descriptorsByName: Map<string, ContextDescriptor> | undefined;

function loadedDescriptorsByName(): Map<string, ContextDescriptor> {
  const map = new Map<string, ContextDescriptor>();
  for (const facade of Swift.enumerateTypes()) {
    const descriptor = descriptorOf(facade);
    if (!descriptor.isGeneric) {
      map.set(facade.$type.name, descriptor);
    }
  }
  return map;
}

export function appTypesLoaded(): boolean {
  if (descriptorsByName?.has(APP_TYPE)) return true;
  descriptorsByName = loadedDescriptorsByName();
  return descriptorsByName.has(APP_TYPE);
}

export function typeDescriptor(qualifiedName: string): ContextDescriptor | undefined {
  descriptorsByName ??= loadedDescriptorsByName();
  return descriptorsByName.get(qualifiedName);
}

export function moduleOfType(qualifiedName: string): Module {
  const descriptor = typeDescriptor(qualifiedName);
  if (!descriptor) throw new Error(`No loaded Swift type ${qualifiedName}`);
  return Process.getModuleByAddress(descriptor.handle);
}

export type FoundFunction = { module: string; source: string; mangled: string; demangled: string; address: NativePointer };

export function findFunctions(module: Module, identifier: string, prefix: string): FoundFunction[] {
  const found = new Map<string, FoundFunction>();
  const sources: [string, { name: string; address: NativePointer }[]][] = [
    ["symbol table", module.enumerateSymbols()],
    ["exports", module.enumerateExports().filter((exported) => exported.type === "function")],
  ];
  for (const [source, entries] of sources) {
    for (const { name, address } of entries) {
      if (address.isNull() || !name.includes(identifier)) continue;
      const demangled = Swift.demangle(name);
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

export function findSymbol(module: Module, identifier: string, demangledName: string): NativePointer | null {
  for (const { name, address } of [...module.enumerateSymbols(), ...module.enumerateExports()]) {
    if (!address.isNull() && name.includes(identifier) && Swift.demangle(name) === demangledName) return address;
  }
  return null;
}

let conformsToProtocol: NativeFunction<NativePointer, [NativePointer, NativePointer]> | undefined;

export function witnessTable(type: string, protocol: string): NativePointer | null {
  const module = moduleOfType(type);
  const metadata = findSymbol(module, mangledIdentifier(type), `type metadata for ${type}`);
  const descriptor = findSymbol(module, mangledIdentifier(protocol), `protocol descriptor for ${protocol}`);
  if (!metadata || !descriptor) return null;
  conformsToProtocol ??= new NativeFunction(Process.getModuleByName("libswiftCore.dylib").getExportByName("swift_conformsToProtocol"), "pointer", [
    "pointer",
    "pointer",
  ]);
  const table = conformsToProtocol(metadata, descriptor);
  return table.isNull() ? null : table;
}

const LABELLED_MODULES = ["libswiftCore.dylib", "Foundation", "CryptoKit"];

let symbolNames: Map<string, string> | undefined;

function symbolNamesByAddress(): Map<string, string> {
  if (!symbolNames) {
    symbolNames = new Map();
    const modules = [Process.mainModule, moduleOfType(APP_TYPE), ...LABELLED_MODULES.map((name) => Process.findModuleByName(name))];
    for (const module of modules) {
      if (!module) continue;
      for (const { name, address } of [...module.enumerateSymbols(), ...module.enumerateExports()]) {
        if (!address.isNull() && !symbolNames.has(address.toString()))
          symbolNames.set(address.toString(), `${module.name}: ${Swift.demangle(name) ?? name}`);
      }
    }
  }
  return symbolNames;
}

export function pointerNames(registers: Record<string, NativePointer>): Record<string, string> {
  const named: Record<string, string> = {};
  for (const [register, value] of Object.entries(registers)) {
    const symbol = symbolNamesByAddress().get(value.toString());
    const module = symbol ? undefined : Process.findModuleByAddress(value);
    if (symbol) named[register] = symbol;
    else if (module) named[register] = `${module.name}+0x${value.sub(module.base).toString(16)}`;
  }
  return named;
}

export function mangledIdentifier(qualifiedName: string): string {
  const name = qualifiedName.slice(qualifiedName.lastIndexOf(".") + 1);
  return `${name.length}${name}`;
}

export function appCaller(type: string, name: string): () => number {
  const demangled = `${type}.${name}() -> Swift.Int`;
  const [caller] = findFunctions(moduleOfType(type), mangledIdentifier(type), demangled);
  if (!caller) throw new Error(`No function ${demangled} in the target app`);
  const call = new NativeFunction(caller.address, "int64", []);
  return () => call().toNumber();
}

export function bytesAt(address: NativePointer, length: number): string {
  try {
    return [...new Uint8Array(address.readByteArray(length)!)].map((byte) => byte.toString(16).padStart(2, "0")).join(" ");
  } catch (e) {
    return String(e);
  }
}
