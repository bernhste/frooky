import { moduleRegistry } from "../../gum/moduleRegistry";
import type { NativeHookDeclaration, NativeSymbolHookDeclaration } from "../../shared/hook/hookDeclaration";
import { describeNativeTarget } from "../../shared/inputParsing/inputNativeHookCollection";
import { logger } from "../../shared/logger";
import { CURRENT_PLATFORM } from "../../shared/platform";
import { compileNamePattern } from "../../shared/namePattern";
import { errorMessage, plural } from "../../shared/utils";
import type { NativeHook } from "./nativeHook";
import { applyBlockedFunctions, warnOnHighFrequencyLibcHook } from "./nativeHookChecks";

export type ModuleExports = {
  find: (symbol: string) => NativePointer | undefined;
  functions: () => ModuleExportDetails[];
  isVariable: (symbol: string, address: NativePointer) => boolean;
  findImport: (symbol: string) => NativePointer | undefined;
};

const sectionCache = new Map<string, ModuleSectionDetails[]>();
const importCache = new Map<string, ModuleImportDetails[]>();

function cachedPerModule<T>(cache: Map<string, T>, module: Module, read: () => T): T {
  const key = `${module.path}@${module.base}`;
  let value = cache.get(key);
  if (value === undefined) {
    value = read();
    cache.set(key, value);
  }
  return value;
}

const moduleSections = (module: Module): ModuleSectionDetails[] => cachedPerModule(sectionCache, module, () => module.enumerateSections());

// Executable code sections for ELF and Mach-O (Frida omits Mach-O segment prefixes).
const CODE_SECTION = /^(\.(text|plt|init|fini)(\.|$)|__(text|stubs|auth_stubs|stub_helper|objc_stubs)$)/;

function sectionAt(module: Module, address: NativePointer): ModuleSectionDetails | undefined {
  return moduleSections(module).find((s) => address.compare(s.address) >= 0 && address.compare(s.address.add(s.size)) < 0);
}

// Section checks avoid reading the full memory map and reject data mapped into an executable segment.
function isInCodeSection(address: NativePointer, module: Module): boolean {
  const section = sectionAt(module, address);
  return section !== undefined && CODE_SECTION.test(section.name);
}

// Set `findByName` only for already-loaded modules: findExportByName() and enumerateImports() abort the linker while a module is loading.
export function moduleExports(module: Module, findByName: boolean): ModuleExports {
  let exports: ModuleExportDetails[] | undefined;
  let addresses: Map<string, NativePointer> | undefined;
  const all = () => (exports ??= module.enumerateExports());
  const isExportedVariable = (symbol: string) => all().some((e) => e.name === symbol && e.type === "variable");
  return {
    find: findByName
      ? (symbol) => module.findExportByName(symbol) ?? undefined
      : (symbol) => (addresses ??= new Map(all().map((e) => [e.name, e.address]))).get(symbol),
    functions: () => all().filter((e) => e.type === "function"),
    isVariable: findByName ? (symbol, address) => !isInCodeSection(address, module) && isExportedVariable(symbol) : isExportedVariable,
    findImport: findByName
      ? (symbol) => cachedPerModule(importCache, module, () => module.enumerateImports()).find((i) => i.name === symbol)?.address
      : () => undefined,
  };
}

// Frida's ApiResolver searches the exports of all loaded modules in C, much faster than enumerateExports() of each one. Its
// patterns also match the path and treat `?` as a wildcard, so the names are checked again; null for a pattern it can't express.
export function loadedModuleFunctions(modulePattern: string, symbol: string): Map<Module, ModuleExportDetails[]> | null {
  if (/[?!/\r\n]/.test(modulePattern + symbol)) return null;
  const isModule = compileNamePattern(modulePattern);
  const modules = [...moduleRegistry.modules()].filter((module) => isModule.test(module.name));
  // ApiResolver lists all modules first, which takes longer than comparing their names.
  if (modules.length === 0) return new Map();
  const isSymbol = compileNamePattern(symbol);
  const byBase = new Map<string, Module>();
  const byPath = new Map<string, Module>();
  for (const module of modules) {
    byBase.set(module.base.toString(), module);
    if (!byPath.has(module.path)) byPath.set(module.path, module);
  }
  const found = new Map<Module, ModuleExportDetails[]>();
  for (const { name, address } of new ApiResolver("module").enumerateMatches(`exports:${modulePattern}!${symbol}`)) {
    const separator = name.lastIndexOf("!");
    const listedIn = byPath.get(name.slice(0, separator));
    // On iOS, it lists a function that several matching modules export once, not always in the one that defines it.
    const owner = listedIn && isInModule(address, listedIn) ? listedIn : byBase.get(moduleRegistry.findByAddress(address)?.base.toString() ?? "");
    const module = owner ?? listedIn;
    const functionName = name.slice(separator + 1);
    if (!module || !isSymbol.test(functionName)) continue;
    const functions = found.get(module) ?? [];
    if (functions.length === 0) found.set(module, functions);
    functions.push({ type: "function", name: functionName, address });
  }
  return new Map(modules.filter((module) => found.has(module)).map((module) => [module, found.get(module)!]));
}

export function resolveNativeHook(declaration: NativeHookDeclaration, module: Module, exports: ModuleExports): NativeHook[] | null {
  const target = describeNativeTarget(declaration.module, declaration);
  try {
    if (declaration.symbol?.includes("*")) return resolveSymbolPattern(declaration, module, exports);
    const address =
      declaration.symbol !== undefined ? resolveSymbol(declaration.symbol, module, exports) : resolveModuleOffset(declaration.offset, module);
    logger.debug(`Address of function ${target} found: ${address}.`);
    return [toNativeHook(declaration, module, address)];
  } catch (e) {
    logger.warn(errorMessage(e));
    return null;
  }
}

export function resolveNativeHookInMatchingModule(declaration: NativeSymbolHookDeclaration, module: Module, exports: ModuleExports): NativeHook[] {
  const hook = applyBlockedFunctions({ ...declaration, module: module.name });
  if (!hook?.symbol) return [];
  try {
    if (hook.symbol.includes("*")) return resolveSymbolPattern(hook, module, exports);
    const address = resolveSymbol(hook.symbol, module, exports);
    warnOnHighFrequencyLibcHook(hook);
    return [toNativeHook(hook, module, address)];
  } catch (e) {
    logger.debug(errorMessage(e));
    return [];
  }
}

function toNativeHook(declaration: NativeHookDeclaration, module: Module, address: NativePointer): NativeHook {
  return {
    module,
    moduleName: module.name,
    symbolName: declaration.symbol,
    offset: declaration.offset,
    address,
    params: declaration.params,
    returns: declaration.returns,
    hookSettings: declaration.hookSettings,
    decoderSettings: declaration.decoderSettings,
  };
}

// Deduplicate by address so aliased symbols (e.g. memcpy/memmove) are only hooked once.
function resolveSymbolPattern(declaration: NativeSymbolHookDeclaration, module: Module, exports: ModuleExports): NativeHook[] {
  const pattern = declaration.symbol;
  const regExp = compileNamePattern(pattern);
  const addresses = new Set<string>();
  const hooks: NativeHook[] = [];
  for (const { name, address } of exports.functions()) {
    if (!regExp.test(name) || addresses.has(address.toString())) continue;
    const hook = applyBlockedFunctions({ ...declaration, symbol: name });
    if (!hook) continue;
    addresses.add(address.toString());
    warnOnHighFrequencyLibcHook(hook);
    hooks.push(toNativeHook(hook, module, address));
  }
  if (hooks.length === 0) throw Error(`Skipping hook for '${pattern}'. No exported function of module '${module.name}' matches it.`);
  logger.debug(`${plural(hooks.length, "function")} of module '${module.name}' match '${pattern}'.`);
  return hooks;
}

// Rejects symbols imported from another library: findExportByName() may resolve them like dlsym(), otherwise enumerateImports() finds them.
function resolveSymbol(symbol: string, module: Module, exports: ModuleExports): NativePointer {
  const exported = exports.find(symbol);
  const address = exported !== undefined && isInModule(exported, module) ? exported : undefined;
  if (address && exports.isVariable(symbol, address)) {
    throw Error(
      `Skipping hook for '${symbol}'. Module '${module.name}' exports it as a variable, not as a function: a hook would overwrite its value.`,
    );
  }
  if (!address) {
    const linked = exported ?? exports.findImport(symbol);
    if (!linked) throw Error(`Skipping hook for '${symbol}'. This symbol does not exist in module '${module.name}'.`);
    const owner = Process.findModuleByAddress(linked)?.name;
    throw Error(
      `Skipping hook for '${symbol}'. Module '${module.name}' doesn't define it but links it from ${owner ? `'${owner}'` : "another library"}: hook it there${owner ? ` with 'module: ${owner}'` : ""}, and with 'callerFilter: { equals: ${module.name} }' for its calls from '${module.name}' only.`,
    );
  }
  return address;
}

function isInModule(address: NativePointer, module: Module): boolean {
  return address.compare(module.base) >= 0 && address.compare(module.base.add(module.size)) < 0;
}

// Elf64_Ehdr / Elf32_Ehdr / mach_header_64 at the start of the executable segment.
const MODULE_HEADER =
  CURRENT_PLATFORM === "ios" ? { name: "Mach-O header", size: 0x20 } : { name: "ELF header", size: Process.pointerSize === 8 ? 0x40 : 0x34 };

function resolveModuleOffset(offset: string, module: Module): NativePointer {
  const target = `${module.name}+${offset}`;
  const moduleOffset = ptr(offset);
  if (moduleOffset.compare(ptr(module.size)) >= 0) {
    throw Error(`Skipping hook for '${target}'. The offset is outside the module, which is only 0x${module.size.toString(16)} bytes large.`);
  }
  if (moduleOffset.compare(ptr(MODULE_HEADER.size)) < 0) {
    throw Error(`Skipping hook for '${target}'. The offset points into the ${MODULE_HEADER.name} at the start of the module, not to a function.`);
  }
  const address = module.base.add(offset);
  if (isInCodeSection(address, module)) return address;
  // Mach-O's executable __TEXT segment also holds load commands and constants.
  if (CURRENT_PLATFORM === "ios") {
    const section = sectionAt(module, address);
    throw Error(
      `Skipping hook for '${target}'. The offset points into ${section ? `the section '${section.name}', which holds data` : "the load commands of the module"}, not code; check that the offset is the function's address in this exact build of the module minus its base (e.g. from 'nm --defined-only').`,
    );
  }
  const range = Process.findRangeByAddress(address);
  if (!range || !range.protection.includes("x")) {
    throw Error(
      `Skipping hook for '${target}'. The address ${address} is not executable (${range ? range.protection : "unmapped"}); check that the offset is a function's virtual address minus the image base, not a file offset.`,
    );
  }
  // Small ELF libraries often map .rodata and .dynsym into the executable segment.
  const section = sectionAt(module, address);
  if (section && !CODE_SECTION.test(section.name)) {
    throw Error(
      `Skipping hook for '${target}'. The offset points into the section '${section.name}', which holds data, not code; check that the offset is the function's address in this exact build and ABI of the library (e.g. from 'nm -D --defined-only ${module.name}').`,
    );
  }
  return address;
}
