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
// `names` has the name of each symbol on a line, which starts at the offset in `starts`.
// `byWord` has the symbols that contain a word already searched for.
type ModuleSymbols = { symbols: NamedAddress[]; names: string; starts: Uint32Array; byWord: Map<string, NamedAddress[]> };

const MAX_CACHED_MODULES = 8;
const moduleSymbolsCache = new Map<string, ModuleSymbols>();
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
function moduleSymbols(module: Module): ModuleSymbols {
  let cached = moduleSymbolsCache.get(module.path);
  if (!cached) {
    const symbols = [...module.enumerateSymbols(), ...module.enumerateExports().filter(({ type }) => type === "function")];
    const starts = new Uint32Array(symbols.length);
    let start = 0;
    for (let i = 0; i < symbols.length; i++) {
      starts[i] = start;
      start += symbols[i].name.length + 1;
    }
    cached = { symbols, names: symbols.map(({ name }) => name).join("\n"), starts, byWord: new Map() };
    if (moduleSymbolsCache.size >= MAX_CACHED_MODULES) {
      const oldest = moduleSymbolsCache.keys().next().value;
      if (oldest !== undefined) moduleSymbolsCache.delete(oldest);
    }
    moduleSymbolsCache.set(module.path, cached);
  }
  return cached;
}

function lineAt(starts: Uint32Array, offset: number): number {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (starts[middle] <= offset) low = middle;
    else high = middle - 1;
  }
  return low;
}

// Searches all names as one text, as a loop over the 100,000 symbols and more of a framework takes longer.
function symbolsContaining({ symbols, names, starts, byWord }: ModuleSymbols, text: string): NamedAddress[] {
  const found: NamedAddress[] = [];
  let offset = names.indexOf(text);
  while (offset !== -1) {
    const line = lineAt(starts, offset);
    found.push(symbols[line]);
    offset = line + 1 < starts.length ? names.indexOf(text, starts[line + 1]) : -1;
  }
  byWord.set(text, found);
  return found;
}

// Without the `_` of Mach-O, and without imported symbols (e.g. from libswiftCore), which have address 0.
function definedSymbols(symbols: NamedAddress[], matches: (symbolName: string) => boolean): NamedAddress[] {
  const defined = new Map<string, NamedAddress>();
  for (const symbol of symbols) {
    if (!matches(symbol.name) || symbol.address.isNull()) continue;
    const address = symbol.address.strip();
    const name = withoutSymbolPrefix(symbol.name);
    const key = `${address}:${name}`;
    if (!defined.has(key)) defined.set(key, { name, address });
  }
  return [...defined.values()];
}

export function hasSwiftSymbols(module: Module): boolean {
  return moduleSymbols(module).symbols.some(({ name, address }) => isSwiftSymbol(name) && !address.isNull());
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

function subwords(identifier: string): string[] {
  const words = /^[A-Za-z0-9_$]+$/.test(identifier) ? (identifier.match(IDENTIFIER_SUBWORDS) ?? []) : [];
  return [...new Set(words)].sort((a, b) => b.length - a.length);
}

// The words of each type in `Module.Outer.Inner`, outermost first. Of a name that isn't plain, e.g. of a private type,
// only the last part is known to be in the symbol as it is written.
function typeSubwords(typeName: string): string[][] {
  const parts = typeName.split(".");
  return (/[<(]/.test(typeName) ? parts.slice(-1) : parts.slice(parts.length > 1 ? 1 : 0)).map(subwords);
}

function hasStdlibSubstitutions(typeName: string): boolean {
  return typeName.startsWith("Swift.") || typeName.startsWith("_Concurrency.");
}

// Word substitutions (`0A...`) only refer to words spelled earlier in the same symbol, so every subword of an ASCII
// type name still appears verbatim unless the type uses a standard-library `S...` substitution.
export function typeSymbolFilter(typeName: string): (symbolName: string) => boolean {
  const allowStdlibSubstitution = hasStdlibSubstitutions(typeName);
  const words = [...new Set(typeSubwords(typeName).flat())].sort((a, b) => b.length - a.length);
  return (symbolName: string) => {
    if (allowStdlibSubstitution && STDLIB_SUBSTITUTION_SYMBOL.test(symbolName)) return true;
    for (let i = 0; i < words.length; i++) {
      if (!symbolName.includes(words[i])) return false;
    }
    return isSwiftSymbol(symbolName);
  };
}

const MIN_SEARCH_WORD_LENGTH = 3;

// Searching a framework's names takes longer than checking the symbols found for another type. So the first search is for
// the outermost type, whose symbols include those of all types nested in it.
function candidateSymbols(module: ModuleSymbols, typeName: string): NamedAddress[] {
  if (hasStdlibSubstitutions(typeName)) return module.symbols;
  const words = typeSubwords(typeName);
  let fewest: NamedAddress[] | undefined;
  for (const word of words.flat()) {
    const known = module.byWord.get(word);
    if (known && (!fewest || known.length < fewest.length)) fewest = known;
  }
  if (fewest) return fewest;
  const longest = words.map(([word = ""]) => word);
  const word = longest.find(({ length }) => length >= MIN_SEARCH_WORD_LENGTH) ?? longest.find(({ length }) => length > 0);
  return word === undefined ? module.symbols : symbolsContaining(module, word);
}

function symbolsOfType(module: Module, typeName: string): NamedAddress[] {
  return definedSymbols(candidateSymbols(moduleSymbols(module), typeName), typeSymbolFilter(typeName));
}

const DISPATCH_THUNK_PREFIX = /^dispatch thunk of /;

// Scans the symbol table too: the bridge's member index (`enumerateMethods()`) only reads exports and initializers,
// which misses an app's `internal` and `private` methods.
export function findTypeMethods(module: Module, typeName: string): SwiftMethodDetails[] {
  const cacheKey = `${module.path}:${typeName}`;
  const cached = typeMethodsCache.get(cacheKey);
  if (cached) return cached;

  // Exclude nested types and property accessors.
  const methodStart = /^[A-Za-z_]\w*(<.*>)?\(/;

  const methods = new Map<string, SwiftMethodDetails>();
  const methodsBySignature = new Set<string>();
  const initsBySignature = new Map<string, SwiftMethodDetails>();
  const allocatingInits: { name: string; address: NativePointer; mangledName: string }[] = [];
  const dispatchThunks: { stripped: string; tail: string; address: NativePointer; mangledName: string; isStatic: boolean }[] = [];
  const symbols = symbolsOfType(module, typeName);

  for (let i = 0; i < symbols.length; i++) {
    const symbol = symbols[i];
    const mangledName = symbol.name;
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
    for (const symbol of definedSymbols(moduleSymbols(module).symbols, isSwiftSymbol)) {
      const key = symbol.address.toString();
      if (!mangledNames.has(key)) mangledNames.set(key, symbol.name);
    }
    mangledNamesCache.set(module.path, mangledNames);
  }
  return mangledNames.get(stripped.toString());
}
