import type { Class, Enum, Struct } from "frida-swift-bridge/dist/lib/types.js";
import { tryDemangleSymbol } from "frida-swift-bridge/dist/lib/symbols.js";
import { isMangledSwiftSymbol, withoutStatic, withoutSymbolPrefix } from "./swiftMethodDeclaration";

// A method by its demangled symbol, e.g. `MyApp.LoginViewModel.authenticate(user: Swift.String) -> Swift.Bool`, and
// its mangled one without the Mach-O `_` prefix, if known
export type SwiftMethodDetails = { name: string; address: NativePointer; mangledName?: string; isStatic?: boolean };

type NamedAddress = { name: string; address: NativePointer };

// enumerating the symbols and exports of a module is expensive, so it is done once per module
const moduleSymbolsCache = new Map<string, NamedAddress[]>();

// The symbols of a module, then its exported functions. A framework's public methods are exported, also when its symbol
// table doesn't list them, e.g. Apple's frameworks in the dyld shared cache. Exports are named without the `_` prefix.
function moduleSymbols(module: Module): NamedAddress[] {
  let symbols = moduleSymbolsCache.get(module.path);
  if (!symbols) {
    const exports = module.enumerateExports().filter((exported) => exported.type === "function");
    symbols = [...module.enumerateSymbols(), ...exports];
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
  const module = Process.findModuleByAddress(type.descriptor.handle);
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
  return [...methods.values()];
}

// The method with the mangled symbol `mangledName`, if it is one of `type`, whose qualified name is `typeName`: looked
// up in the type's module, else in every module (e.g. for a method of an extension in another module). A symbol finds
// methods the bridge doesn't list, e.g. the `final` methods of a class, which aren't in its vtable.
export function findMethodBySymbol(type: Class | Struct | Enum, typeName: string, mangledName: string): SwiftMethodDetails | undefined {
  const symbol = withoutSymbolPrefix(mangledName);
  // Frida names Mach-O symbols with or without their `_`, depending on how they are found
  const names = [symbol, `_${symbol}`];
  const module = Process.findModuleByAddress(type.descriptor.handle);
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

// the mangled Swift symbols of a module by their address, built once per module
const mangledNamesCache = new Map<string, Map<string, string>>();

// The mangled symbol of the function at `address`, e.g. of a class method the bridge lists by its demangled name. From
// the module's symbol table: DebugSymbol names Swift functions demangled on Darwin.
export function mangledNameAt(address: NativePointer): string | undefined {
  const module = Process.findModuleByAddress(address);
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
