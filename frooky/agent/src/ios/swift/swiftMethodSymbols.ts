import type { Class, Enum, Struct } from "frida-swift-bridge/dist/lib/types.js";
import { findCachedModuleByAddress } from "../../native/cachedModuleMap";
import { isMangledSwiftSymbol, withoutStatic, withoutSymbolPrefix } from "./swiftMethodDeclaration";

// A method by its demangled symbol, e.g. `MyApp.LoginViewModel.authenticate(user: Swift.String) -> Swift.Bool`, and
// its mangled one without the Mach-O `_` prefix, if known
export type SwiftMethodDetails = { name: string; address: NativePointer; mangledName?: string; isStatic?: boolean };

type NamedAddress = { name: string; address: NativePointer };

// enumerating the symbols and exports of a module is expensive, so it is cached with a cap to bound memory
const MAX_CACHED_MODULES = 8;
const MAX_CACHED_DEMANGLES = 10_000;
const moduleSymbolsCache = new Map<string, NamedAddress[]>();
const valueTypeMethodsCache = new Map<string, SwiftMethodDetails[]>();
// the mangled Swift symbols of a module by their address, built once per module
const mangledNamesCache = new Map<string, Map<string, string>>();
const demangleCache = new Map<string, string | null>();

let swiftDemangleFn: NativeFunction<NativePointer, [NativePointer, number, NativePointer, NativePointer, number]> | undefined;
let freeFn: NativeFunction<void, [NativePointer]> | undefined;

// Demangles a Swift symbol via libswiftCore's `swift_demangle`, freeing the returned malloc'd buffer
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

// Releases symbol-table caches after a hook resolution pass so large framework symbol tables are not retained
export function clearSymbolCaches(): void {
  moduleSymbolsCache.clear();
  valueTypeMethodsCache.clear();
  mangledNamesCache.clear();
  demangleCache.clear();
}

// The symbols of a module, then its exported functions not already listed. A framework's public methods are exported,
// also when its symbol table doesn't list them, e.g. Apple's frameworks in the dyld shared cache. Exports are named
// without the `_` prefix.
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

// The address of the first symbol or export of a module whose name, without the Mach-O `_`, starts with `prefix`
export function findSymbolWithPrefix(module: Module, prefix: string): NativePointer | undefined {
  return moduleSymbols(module).find((symbol) => withoutSymbolPrefix(symbol.name).startsWith(prefix) && !symbol.address.isNull())?.address;
}

// Whether a module has Swift symbols: an app built for release has none in its symbol table, so its methods of structs
// and enums aren't found, and its classes' methods have no names
export function hasSwiftSymbols(module: Module): boolean {
  // an imported symbol, e.g. of libswiftCore, is listed at address 0
  return moduleSymbols(module).some((symbol) => !symbol.address.isNull() && isMangledSwiftSymbol(symbol.name));
}

// The methods of a struct or enum, named by their demangled symbol like the bridge names the methods of a class. The
// bridge lists only class methods (from the vtable); struct and enum methods are dispatched statically, so they are
// found by their symbols: every symbol or export of the type's module that demangles to `<typeName>.method(...) -> ...`,
// with `typeName` the type's qualified name, e.g. `CryptoKit.Insecure.MD5`. An app's own methods are only found if its
// symbols are not stripped.
export function findValueTypeMethods(type: Struct | Enum, typeName: string): SwiftMethodDetails[] {
  const cacheKey = type.descriptor.handle.toString();
  const cached = valueTypeMethodsCache.get(cacheKey);
  if (cached) return cached;

  const module = findCachedModuleByAddress(type.descriptor.handle);
  if (!module) return [];

  // in a mangled symbol, an identifier is prefixed with its length: a cheap check before demangling
  const mangledIdentifier = `${type.$name.length}${type.$name}`;
  const prefix = `${typeName}.`;
  // the method name and its arguments right behind the type name, which leaves out nested types and accessors
  const methodStart = /^[A-Za-z_]\w*(<.*>)?\(/;

  const methods = new Map<string, SwiftMethodDetails>();
  for (const symbol of moduleSymbols(module)) {
    if (!symbol.name.includes(mangledIdentifier)) continue;
    const demangled = tryDemangleSymbol(symbol.name);
    if (!demangled) continue;
    const name = withoutStatic(demangled);
    if (!name.startsWith(prefix) || !methodStart.test(name.slice(prefix.length))) continue;
    // the same implementation can have several symbols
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

// The method with the mangled symbol `mangledName`, if it is one of `type`, whose qualified name is `typeName`: looked
// up in the type's module, else in every module (e.g. for a method of an extension in another module). A symbol finds
// methods the bridge doesn't list, e.g. the `final` methods of a class, which aren't in its vtable.
export function findMethodBySymbol(type: Class | Struct | Enum, typeName: string, mangledName: string): SwiftMethodDetails | undefined {
  const symbol = withoutSymbolPrefix(mangledName);
  // Frida names Mach-O symbols with or without their `_`, depending on how they are found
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

// The mangled symbol of the function at `address`, e.g. of a class method the bridge lists by its demangled name. From
// the module's symbol table: DebugSymbol names Swift functions demangled on Darwin.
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
