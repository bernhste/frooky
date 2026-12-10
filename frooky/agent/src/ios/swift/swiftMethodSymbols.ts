import Swift, { isSwiftSymbol } from "frida-swift-bridge";
import { findCachedModuleByAddress } from "../../interceptor/cachedModuleMap";
import { closingBracket, withoutStatic, withoutSymbolPrefix } from "./swiftMethodDeclaration";

export type SwiftMethodDetails = {
  name: string;
  address: NativePointer;
  mangledName?: string;
  isStatic?: boolean;
};

type NamedAddress = { name: string; address: NativePointer };

const MAX_CACHED_MODULES = 8;
const moduleSymbolsCache = new Map<string, NamedAddress[]>();
const typeMethodsCache = new Map<string, SwiftMethodDetails[]>();
const mangledNamesCache = new Map<string, Map<string, string>>();

export function clearSymbolCaches(): void {
  moduleSymbolsCache.clear();
  typeMethodsCache.clear();
  mangledNamesCache.clear();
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
      if (!sym.address.isNull()) seen.add(`${sym.address.strip()}:${withoutSymbolPrefix(sym.name)}`);
    }
    const rawExports = module.enumerateExports();
    for (let i = 0; i < rawExports.length; i++) {
      const exp = rawExports[i];
      if (exp.type !== "function") continue;
      if (!exp.address.isNull() && seen.has(`${exp.address.strip()}:${exp.name}`)) continue;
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

export function hasSwiftSymbols(module: Module): boolean {
  // Imported symbols (e.g. from libswiftCore) have address 0.
  return moduleSymbols(module).some((symbol) => !symbol.address.isNull() && isSwiftSymbol(symbol.name));
}

function memberTailOf(demangledWithoutStatic: string, typeName: string): string | undefined {
  if (demangledWithoutStatic.startsWith(`${typeName}.`)) {
    return demangledWithoutStatic.slice(typeName.length + 1);
  }
  if (demangledWithoutStatic.startsWith(`${typeName}<`)) {
    const close = closingBracket(demangledWithoutStatic, typeName.length);
    if (close !== -1 && demangledWithoutStatic[close + 1] === ".") {
      return demangledWithoutStatic.slice(close + 2);
    }
  }
  return undefined;
}

// Issue 8 of swiftBridgeWorkarounds.ts (frida-swift-bridge `runtime/method.ts`: `enumerateMethods()`,
// `runtime/symbol-index.ts`):
//   Symptom: `Swift.modules.<Module>.<Type>` / `enumerateMethods()` misses `internal` and `private` Swift methods on
//     structs, enums, and `final`/`static` class methods in non-stripped app binaries.
//   Root cause: `symbol-index.ts` indexes only `module.enumerateExports()` (Mach-O export trie), skipping local symbols
//     in `LC_SYMTAB` (`module.enumerateSymbols()`), and `enumerateMethods()` only scans vtable slots plus exported
//     `fC`/`fc` initializers.
//   Upstream PR: Index `module.enumerateSymbols()` alongside `module.enumerateExports()` in `runtime/symbol-index.ts`
//     so `enumerateMethods()` discovers non-exported Swift method symbols in unstripped Mach-O images.
export function findTypeMethods(module: Module, typeName: string, leafName: string): SwiftMethodDetails[] {
  const cacheKey = `${module.path}:${typeName}`;
  const cached = typeMethodsCache.get(cacheKey);
  if (cached) return cached;

  // Mangled identifiers are length-prefixed; pre-filter before calling swift_demangle.
  const mangledIdentifier = `${leafName.length}${leafName}`;
  // Exclude nested types and property accessors.
  const methodStart = /^[A-Za-z_]\w*(<.*>)?\(/;

  const methods = new Map<string, SwiftMethodDetails>();
  const allocatingInits: SwiftMethodDetails[] = [];
  const initSignatures = new Set<string>();

  for (const symbol of moduleSymbols(module)) {
    if (symbol.address.isNull() || !symbol.name.includes(mangledIdentifier)) continue;
    const demangled = Swift.demangle(symbol.name);
    if (!demangled) continue;
    const stripped = withoutStatic(demangled);
    const tail = memberTailOf(stripped, typeName);
    if (!tail || !methodStart.test(tail)) continue;
    const address = symbol.address.strip();
    const mangledName = withoutSymbolPrefix(symbol.name);
    if (tail.startsWith("__allocating_init(")) {
      const normalized = `${typeName}.${tail.replace(/^__allocating_/, "")}`;
      allocatingInits.push({ name: normalized, address, mangledName, isStatic: true });
      continue;
    }
    if (tail.startsWith("init(")) initSignatures.add(`${typeName}.${tail}`);
    methods.set(address.toString(), {
      name: stripped,
      address,
      mangledName,
      isStatic: /^(?:static|class) /.test(demangled),
    });
  }

  for (const init of allocatingInits) {
    if (!initSignatures.has(init.name) && !methods.has(init.address.toString())) {
      methods.set(init.address.toString(), init);
    }
  }

  const result = [...methods.values()];
  typeMethodsCache.set(cacheKey, result);
  return result;
}

// Falls back to global lookup for cross-module extensions.
export function findMethodBySymbol(module: Module, typeName: string, mangledName: string): SwiftMethodDetails | undefined {
  const symbol = withoutSymbolPrefix(mangledName);
  // Frida may include or omit the leading Mach-O '_' depending on the lookup API.
  const names = [symbol, `_${symbol}`];
  let address: NativePointer | null = null;
  for (const name of names) {
    address = module.findSymbolByName(name) ?? module.findExportByName(name) ?? null;
    if (address) break;
  }
  for (const name of names) {
    if (address) break;
    address = DebugSymbol.findFunctionsNamed(name)[0] ?? null;
  }
  if (!address) return undefined;

  const demangled = Swift.demangle(symbol);
  if (!demangled) return undefined;
  const name = withoutStatic(demangled);
  if (memberTailOf(name, typeName) === undefined) return undefined;
  return { name, address: address.strip(), mangledName: symbol, isStatic: /^(?:static|class) /.test(demangled) };
}

// Uses the module symbol table because DebugSymbol returns demangled names on Darwin.
export function mangledNameAt(address: NativePointer): string | undefined {
  const stripped = address.strip();
  const module = findCachedModuleByAddress(stripped);
  if (!module) return undefined;
  let mangledNames = mangledNamesCache.get(module.path);
  if (!mangledNames) {
    mangledNames = new Map();
    for (const symbol of moduleSymbols(module)) {
      if (symbol.address.isNull() || !isSwiftSymbol(symbol.name)) continue;
      const key = symbol.address.strip().toString();
      if (!mangledNames.has(key)) mangledNames.set(key, withoutSymbolPrefix(symbol.name));
    }
    mangledNamesCache.set(module.path, mangledNames);
  }
  return mangledNames.get(stripped.toString());
}
