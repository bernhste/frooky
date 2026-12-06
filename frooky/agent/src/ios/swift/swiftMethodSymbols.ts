import type { Class, Enum, Struct } from "frida-swift-bridge/dist/lib/types.js";
import { tryDemangleSymbol } from "frida-swift-bridge/dist/lib/symbols.js";
import { isMangledSwiftSymbol, withoutStatic, withoutSymbolPrefix } from "./swiftMethodDeclaration";

// A method by its demangled symbol, e.g. `MyApp.LoginViewModel.authenticate(user: Swift.String) -> Swift.Bool`, and
// its mangled one without the Mach-O `_` prefix, if known
export type SwiftMethodDetails = { name: string; address: NativePointer; mangledName?: string; isStatic?: boolean };

// enumerating the symbols of a module is expensive, so it is done once per module
const moduleSymbolsCache = new Map<string, ModuleSymbolDetails[]>();

function moduleSymbols(module: Module): ModuleSymbolDetails[] {
  let symbols = moduleSymbolsCache.get(module.path);
  if (!symbols) {
    symbols = module.enumerateSymbols();
    moduleSymbolsCache.set(module.path, symbols);
  }
  return symbols;
}

// The methods of a struct or enum, named by their demangled symbol like the bridge names the methods of a class. The
// bridge lists only class methods (from the vtable); struct and enum methods are dispatched statically, so they are
// found by their symbols: every symbol of the type's module that demangles to `Module.Type.method(...) -> ...`. The
// module's symbols must not be stripped.
export function findValueTypeMethods(type: Struct | Enum): SwiftMethodDetails[] {
  const module = Process.findModuleByAddress(type.descriptor.handle);
  if (!module) return [];

  // in a mangled symbol, an identifier is prefixed with its length: a cheap check before demangling
  const mangledIdentifier = `${type.$name.length}${type.$name}`;
  const prefix = `${type.$moduleName}.${type.$name}.`;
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

// The method with the mangled symbol `mangledName`, if it is one of `type`: looked up in the type's module, else in
// every module (e.g. for a method of an extension in another module). A symbol finds methods the bridge doesn't list,
// e.g. the `final` methods of a class, which aren't in its vtable.
export function findMethodBySymbol(type: Class | Struct | Enum, mangledName: string): SwiftMethodDetails | undefined {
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
  if (!name.startsWith(`${type.$moduleName}.${type.$name}.`)) return undefined;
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
