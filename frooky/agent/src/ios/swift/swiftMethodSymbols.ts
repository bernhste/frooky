import Swift, { isSwiftSymbol } from "frida-swift-bridge";
import { moduleRegistry } from "../../gum/moduleRegistry";
import { setTimeoutOnJsThread } from "../../shared/jsThread";
import { closingBracket, withoutStatic, withoutSymbolPrefix } from "./swiftMethodDeclaration";

export type SwiftMethodDetails = {
  name: string;
  address: NativePointer;
  allocatingAddress?: NativePointer;
  mangledName?: string;
  isStatic?: boolean;
};

type NamedAddress = { name: string; address: NativePointer };

const MAX_CACHED_MODULES = 8;
const moduleSymbolsCache = new Map<string, NamedAddress[]>();
const typeMethodsCache = new Map<string, SwiftMethodDetails[]>();
const mangledNamesCache = new Map<string, Map<string, string>>();
let activeSymbolLookups = 0;
let cacheReleaseScheduled = false;

export function clearSymbolCaches(): void {
  moduleSymbolsCache.clear();
  typeMethodsCache.clear();
  mangledNamesCache.clear();
}

export function retainSymbolCaches(): void {
  activeSymbolLookups++;
}

// Defers eviction until concurrent config loads finish so sibling hook files reuse scanned framework symbol tables.
export function releaseSymbolCaches(): void {
  activeSymbolLookups = Math.max(0, activeSymbolLookups - 1);
  if (activeSymbolLookups > 0 || cacheReleaseScheduled) return;
  cacheReleaseScheduled = true;
  setTimeoutOnJsThread(() => {
    cacheReleaseScheduled = false;
    if (activeSymbolLookups === 0) clearSymbolCaches();
  }, 0);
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
      // Imported symbols (e.g. from libswiftCore) have address 0.
      if (sym.address.isNull() || !isSwiftSymbol(sym.name)) continue;
      const address = sym.address.strip();
      const name = withoutSymbolPrefix(sym.name);
      seen.add(`${address}:${name}`);
      symbols.push({ name, address });
    }
    const rawExports = module.enumerateExports();
    for (let i = 0; i < rawExports.length; i++) {
      const exp = rawExports[i];
      if (exp.type !== "function" || exp.address.isNull() || !isSwiftSymbol(exp.name)) continue;
      const address = exp.address.strip();
      const name = withoutSymbolPrefix(exp.name);
      if (seen.has(`${address}:${name}`)) continue;
      symbols.push({ name, address });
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
  return moduleSymbols(module).length > 0;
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

const IDENTIFIER_SUBWORDS = /[A-Z]+(?=[A-Z][a-z])|[A-Z]?[a-z]+|[A-Z]+|[0-9]+/g;
const STDLIB_SUBSTITUTION_SYMBOL = /^_?(?:\$[sS]|_T0)S/;

function typeSubwords(leafName: string): string[] {
  return /^[A-Za-z0-9_$]+$/.test(leafName) ? [...new Set(leafName.match(IDENTIFIER_SUBWORDS) ?? [])].sort((a, b) => b.length - a.length) : [];
}

// Word substitutions (`0A...`) only refer to words spelled earlier in the same symbol, so every subword of an ASCII
// type name still appears verbatim unless the type uses a standard-library `S...` substitution.
export function typeSymbolFilter(typeName: string, leafName: string): (symbolName: string) => boolean {
  const allowStdlibSubstitution = typeName.startsWith("Swift.") || typeName.startsWith("_Concurrency.");
  const subwords = typeSubwords(leafName);
  return (symbolName: string) => {
    if (!isSwiftSymbol(symbolName)) return false;
    if (allowStdlibSubstitution && STDLIB_SUBSTITUTION_SYMBOL.test(symbolName)) return true;
    for (let i = 0; i < subwords.length; i++) {
      if (!symbolName.includes(subwords[i])) return false;
    }
    return true;
  };
}

const DISPATCH_THUNK_PREFIX = /^dispatch thunk of /;

// Scans the symbol table too: the bridge's member index (`enumerateMethods()`) only reads exports and initializers,
// which misses an app's `internal` and `private` methods.
export function findTypeMethods(module: Module, typeName: string, leafName: string): SwiftMethodDetails[] {
  const cacheKey = `${module.path}:${typeName}`;
  const cached = typeMethodsCache.get(cacheKey);
  if (cached) return cached;

  const allowStdlibSubstitution = typeName.startsWith("Swift.") || typeName.startsWith("_Concurrency.");
  const subwords = typeSubwords(leafName);
  // Exclude nested types and property accessors.
  const methodStart = /^[A-Za-z_]\w*(<.*>)?\(/;

  const methods = new Map<string, SwiftMethodDetails>();
  const methodsBySignature = new Set<string>();
  const initsBySignature = new Map<string, SwiftMethodDetails>();
  const allocatingInits: { name: string; address: NativePointer; mangledName: string }[] = [];
  const dispatchThunks: { stripped: string; tail: string; address: NativePointer; mangledName: string; isStatic: boolean }[] = [];
  const symbols = moduleSymbols(module);

  for (let i = 0; i < symbols.length; i++) {
    const symbol = symbols[i];
    const mangledName = symbol.name;
    if (!(allowStdlibSubstitution && STDLIB_SUBSTITUTION_SYMBOL.test(mangledName))) {
      let matchesSubwords = true;
      for (let j = 0; j < subwords.length; j++) {
        if (!mangledName.includes(subwords[j])) {
          matchesSubwords = false;
          break;
        }
      }
      if (!matchesSubwords) continue;
    }
    const rawDemangled = Swift.demangle(mangledName);
    if (!rawDemangled) continue;
    const isDispatchThunk = DISPATCH_THUNK_PREFIX.test(rawDemangled);
    const demangled = isDispatchThunk ? rawDemangled.replace(DISPATCH_THUNK_PREFIX, "") : rawDemangled;
    const stripped = withoutStatic(demangled);
    const tail = memberTailOf(stripped, typeName);
    if (!tail || !methodStart.test(tail)) continue;
    const { address } = symbol;
    if (isDispatchThunk) {
      dispatchThunks.push({ stripped, tail, address, mangledName, isStatic: /^(?:static|class) /.test(demangled) });
      continue;
    }
    if (tail.startsWith("__allocating_init(")) {
      const normalized = `${typeName}.${tail.replace(/^__allocating_/, "")}`;
      allocatingInits.push({ name: normalized, address, mangledName });
      continue;
    }
    const detail: SwiftMethodDetails = {
      name: stripped,
      address,
      mangledName,
      isStatic: /^(?:static|class) /.test(demangled),
    };
    methods.set(address.toString(), detail);
    methodsBySignature.add(stripped);
    if (tail.startsWith("init(")) initsBySignature.set(stripped, detail);
  }

  for (const alloc of allocatingInits) {
    const init = initsBySignature.get(alloc.name);
    if (init) {
      if (!init.allocatingAddress && !init.address.equals(alloc.address)) {
        init.allocatingAddress = alloc.address;
      }
    } else if (!methods.has(alloc.address.toString())) {
      const detail: SwiftMethodDetails = {
        name: alloc.name,
        address: alloc.address,
        mangledName: alloc.mangledName,
        isStatic: false,
      };
      methods.set(alloc.address.toString(), detail);
      methodsBySignature.add(alloc.name);
      initsBySignature.set(alloc.name, detail);
    }
  }

  // Resilient classes in the dyld shared cache often strip internal method bodies and export only `Tj` dispatch thunks.
  for (const thunk of dispatchThunks) {
    const normalized = thunk.tail.startsWith("__allocating_init(") ? `${typeName}.${thunk.tail.replace(/^__allocating_/, "")}` : thunk.stripped;
    if (methodsBySignature.has(normalized) || methods.has(thunk.address.toString())) continue;
    methods.set(thunk.address.toString(), {
      name: normalized,
      address: thunk.address,
      mangledName: thunk.mangledName,
      isStatic: thunk.tail.startsWith("__allocating_init(") ? false : thunk.isStatic,
    });
    methodsBySignature.add(normalized);
  }

  const result = [...methods.values()];
  typeMethodsCache.set(cacheKey, result);
  return result;
}

// Falls back to global lookup for cross-module extensions.
export function findMethodBySymbol(module: Module, typeName: string, mangledName: string): SwiftMethodDetails | undefined {
  const symbol = withoutSymbolPrefix(mangledName);
  // Frida may include or omit the leading Mach-O '_' depending on the lookup API; check the Mach-O export trie first.
  const names = [symbol, `_${symbol}`];
  let address: NativePointer | null = null;
  for (const name of names) {
    address = module.findExportByName(name);
    if (address) break;
  }
  for (const name of names) {
    if (address) break;
    address = module.findSymbolByName(name);
  }
  for (const name of names) {
    if (address) break;
    address = DebugSymbol.findFunctionsNamed(name)[0] ?? null;
  }
  if (!address) return undefined;

  const rawDemangled = Swift.demangle(symbol);
  if (!rawDemangled) return undefined;
  const demangled = rawDemangled.replace(DISPATCH_THUNK_PREFIX, "");
  const name = withoutStatic(demangled);
  if (memberTailOf(name, typeName) === undefined) return undefined;
  return { name, address: address.strip(), mangledName: symbol, isStatic: /^(?:static|class) /.test(demangled) };
}

// Uses the module symbol table because DebugSymbol returns demangled names on Darwin.
export function mangledNameAt(address: NativePointer): string | undefined {
  const stripped = address.strip();
  const module = moduleRegistry.findByAddress(stripped);
  if (!module) return undefined;
  let mangledNames = mangledNamesCache.get(module.path);
  if (!mangledNames) {
    mangledNames = new Map();
    for (const symbol of moduleSymbols(module)) {
      const key = symbol.address.toString();
      if (!mangledNames.has(key)) mangledNames.set(key, symbol.name);
    }
    mangledNamesCache.set(module.path, mangledNames);
  }
  return mangledNames.get(stripped.toString());
}
