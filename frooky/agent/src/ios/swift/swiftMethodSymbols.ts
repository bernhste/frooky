import type { Class, Enum, Struct } from "frida-swift-bridge/dist/lib/types.js";
import { findCachedModuleByAddress } from "../../native/cachedModuleMap";
import { isMangledSwiftSymbol, withoutStatic, withoutSymbolPrefix } from "./swiftMethodDeclaration";

export type SwiftMethodDetails = { name: string; address: NativePointer; mangledName?: string; isStatic?: boolean };

type NamedAddress = { name: string; address: NativePointer };

const MAX_CACHED_MODULES = 8;
const MAX_CACHED_DEMANGLES = 10_000;
const moduleSymbolsCache = new Map<string, NamedAddress[]>();
const valueTypeMethodsCache = new Map<string, SwiftMethodDetails[]>();
const mangledNamesCache = new Map<string, Map<string, string>>();
const demangleCache = new Map<string, string | null>();

let swiftDemangleFn: NativeFunction<NativePointer, [NativePointer, number, NativePointer, NativePointer, number]> | undefined;
let freeFn: NativeFunction<void, [NativePointer]> | undefined;

function tryDemangleSymbol(name: string): string | undefined {
  if (!isMangledSwiftSymbol(name)) return undefined;
  const cached = demangleCache.get(name);
  if (cached !== undefined) return cached ?? undefined;
  try {
    if (!swiftDemangleFn) {
      const core = Process.getModuleByName("libswiftCore.dylib");
      swiftDemangleFn = new NativeFunction(core.getExportByName("swift_demangle"), "pointer", ["pointer", "size_t", "pointer", "pointer", "uint32"]);
      freeFn = new NativeFunction(Module.getGlobalExportByName("free"), "void", ["pointer"]);
    }
    const namePtr = Memory.allocUtf8String(name);
    const outPtr = swiftDemangleFn(namePtr, name.length, NULL, NULL, 0);
    if (outPtr.isNull()) {
      if (demangleCache.size >= MAX_CACHED_DEMANGLES) demangleCache.clear();
      demangleCache.set(name, null);
      return undefined;
    }
    try {
      const demangled = outPtr.readUtf8String() ?? undefined;
      if (demangleCache.size >= MAX_CACHED_DEMANGLES) demangleCache.clear();
      demangleCache.set(name, demangled ?? null);
      return demangled;
    } finally {
      freeFn!(outPtr);
    }
  } catch {
    return undefined;
  }
}

export function clearSymbolCaches(): void {
  moduleSymbolsCache.clear();
  valueTypeMethodsCache.clear();
  mangledNamesCache.clear();
  demangleCache.clear();
}

// Includes function exports because dyld shared cache frameworks omit public methods from their symbol tables.
function moduleSymbols(module: Module): NamedAddress[] {
  let symbols = moduleSymbolsCache.get(module.path);
  if (!symbols) {
    const rawSymbols = module.enumerateSymbols();
    const seen = new Set<string>();
    symbols = [];
    for (let i = 0; i < rawSymbols.length; i++) {
      const sym = rawSymbols[i];
      symbols.push(sym);
      if (!sym.address.isNull()) seen.add(`${sym.address}:${withoutSymbolPrefix(sym.name)}`);
    }
    const rawExports = module.enumerateExports();
    for (let i = 0; i < rawExports.length; i++) {
      const exp = rawExports[i];
      if (exp.type !== "function") continue;
      if (!exp.address.isNull() && seen.has(`${exp.address}:${exp.name}`)) continue;
      symbols.push(exp);
    }
    if (moduleSymbolsCache.size >= MAX_CACHED_MODULES) {
      const oldest = moduleSymbolsCache.keys().next().value;
      if (oldest !== undefined) moduleSymbolsCache.delete(oldest);
    }
    moduleSymbolsCache.set(module.path, symbols);
  }
  return symbols;
}

export function findSymbolWithPrefix(module: Module, prefix: string): NativePointer | undefined {
  return moduleSymbols(module).find((symbol) => withoutSymbolPrefix(symbol.name).startsWith(prefix) && !symbol.address.isNull())?.address;
}

export function hasSwiftSymbols(module: Module): boolean {
  // Imported symbols (e.g. from libswiftCore) have address 0.
  return moduleSymbols(module).some((symbol) => !symbol.address.isNull() && isMangledSwiftSymbol(symbol.name));
}

// Struct and enum methods are statically dispatched and absent from vtables, so they are discovered via module symbols.
export function findValueTypeMethods(type: Struct | Enum, typeName: string): SwiftMethodDetails[] {
  const cacheKey = type.descriptor.handle.toString();
  const cached = valueTypeMethodsCache.get(cacheKey);
  if (cached) return cached;

  const module = findCachedModuleByAddress(type.descriptor.handle);
  if (!module) return [];

  // Mangled identifiers are length-prefixed; pre-filter before calling swift_demangle.
  const mangledIdentifier = `${type.$name.length}${type.$name}`;
  const prefix = `${typeName}.`;
  // Exclude nested types and property accessors.
  const methodStart = /^[A-Za-z_]\w*(<.*>)?\(/;

  const methods = new Map<string, SwiftMethodDetails>();
  for (const symbol of moduleSymbols(module)) {
    if (!symbol.name.includes(mangledIdentifier)) continue;
    const demangled = tryDemangleSymbol(symbol.name);
    if (!demangled) continue;
    const name = withoutStatic(demangled);
    if (!name.startsWith(prefix) || !methodStart.test(name.slice(prefix.length))) continue;
    // Deduplicate multiple symbols aliasing the same implementation.
    methods.set(symbol.address.toString(), {
      name,
      address: symbol.address,
      mangledName: withoutSymbolPrefix(symbol.name),
      isStatic: demangled.startsWith("static "),
    });
  }
  const result = [...methods.values()];
  valueTypeMethodsCache.set(cacheKey, result);
  return result;
}

// Falls back to global lookup for cross-module extensions and finds final class methods absent from vtables.
export function findMethodBySymbol(type: Class | Struct | Enum, typeName: string, mangledName: string): SwiftMethodDetails | undefined {
  const symbol = withoutSymbolPrefix(mangledName);
  // Frida may include or omit the leading Mach-O '_' depending on the lookup API.
  const names = [symbol, `_${symbol}`];
  const module = findCachedModuleByAddress(type.descriptor.handle);
  let address: NativePointer | null = null;
  for (const name of names) {
    address = module?.findSymbolByName(name) ?? module?.findExportByName(name) ?? null;
    if (address) break;
  }
  for (const name of names) {
    if (address) break;
    address = DebugSymbol.findFunctionsNamed(name)[0] ?? null;
  }
  if (!address) return undefined;

  const demangled = tryDemangleSymbol(symbol);
  if (!demangled) return undefined;
  const name = withoutStatic(demangled);
  if (!name.startsWith(`${typeName}.`)) return undefined;
  return { name, address, mangledName: symbol, isStatic: demangled.startsWith("static ") };
}

// Uses the module symbol table because DebugSymbol returns demangled names on Darwin.
export function mangledNameAt(address: NativePointer): string | undefined {
  const module = findCachedModuleByAddress(address);
  if (!module) return undefined;
  let mangledNames = mangledNamesCache.get(module.path);
  if (!mangledNames) {
    mangledNames = new Map();
    for (const symbol of moduleSymbols(module)) {
      const key = symbol.address.toString();
      if (!mangledNames.has(key) && isMangledSwiftSymbol(symbol.name)) mangledNames.set(key, withoutSymbolPrefix(symbol.name));
    }
    mangledNamesCache.set(module.path, mangledNames);
  }
  return mangledNames.get(address.toString());
}
