import { NativeHookDeclaration, NativeSymbolHookDeclaration } from "../../shared/hook/hookDeclaration";
import { describeNativeTarget } from "../../shared/inputParsing/inputNativeHookCollection";
import { logger } from "../../shared/logger";
import { namePatternToRegExp, plural } from "../../shared/utils";
import { NativeHook } from "./nativeHook";
import { applyBlockedFunctions, warnOnHighFrequencyLibcHook } from "./nativeHookNormalizer";

// The exports of a module: `find` looks up one symbol, `functions` lists the exported functions
export type ModuleExports = {
  find: (symbol: string) => NativePointer | undefined;
  functions: () => ModuleExportDetails[];
  // whether `symbol`, exported at `address`, is a variable, e.g. a global, not a function
  isVariable: (symbol: string, address: NativePointer) => boolean;
  // the address of `symbol` if the module imports it from another library, e.g. libc's `malloc` for libcutils.so
  findImport: (symbol: string) => NativePointer | undefined;
};

// Sections and imports per loaded library, e.g. `/apex/com.android.runtime/lib64/bionic/libc.so@0x7f12340000`. A
// library loaded again at the same address from the same path has the same ones.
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

// ELF: e.g. `.text`, `.text.hot`, `.plt` or `.init`, not `.init_array`. Mach-O, which Frida names without the segment:
// `__text`, the stubs that call other libraries and Objective-C methods, not e.g. `__cstring` or `__const` of `__TEXT`.
const CODE_SECTION = /^(\.(text|plt|init|fini)(\.|$)|__(text|stubs|auth_stubs|stub_helper|objc_stubs)$)/;

function sectionAt(module: Module, address: NativePointer): ModuleSectionDetails | undefined {
  return moduleSections(module).find((s) => address.compare(s.address) >= 0 && address.compare(s.address.add(s.size)) < 0);
}

// Whether `address` is in a code section of `module`, which is always mapped executable. False for a variable in
// `.data` or `.bss`, a constant in `.rodata` that an older linker maps into the executable segment, and a library
// without section headers. Cheaper than the protection of the address, which reads the whole memory map.
function isInCodeSection(address: NativePointer, module: Module): boolean {
  const section = sectionAt(module, address);
  return section !== undefined && CODE_SECTION.test(section.name);
}

// Reads the export table at most once, and for exact symbols of a loaded module only if the address of a symbol is
// no code. `findByName`: look up single symbols with findExportByName() and imports with enumerateImports(), only
// for a module that has loaded: while the linker loads it, both make the linker abort the process.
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

// The hooks of `inputHook` in `module`, or null if its symbol or offset doesn't resolve. A `*` in the symbol matches
// any characters of the exported functions' names.
export function resolveNativeHook(inputHook: NativeHookDeclaration, module: Module, exports: ModuleExports): NativeHook[] | null {
  const target = describeNativeTarget(inputHook.module, inputHook);
  try {
    if (inputHook.symbol?.includes("*")) return resolveSymbolPattern(inputHook, module, exports);
    const symbolAddress =
      inputHook.symbol !== undefined ? resolveSymbol(inputHook.symbol, module, exports) : resolveModuleOffset(inputHook.offset, module);
    logger.debug(`Address of function ${target} found: ${symbolAddress}.`);
    return [toNativeHook(inputHook, module, symbolAddress)];
  } catch (e) {
    logger.warn(e instanceof Error ? e.message : String(e));
    return null;
  }
}

// The hooks of `inputHook`, declared with a module wildcard pattern, in `module`, one of the modules it matches. Most
// modules a pattern matches don't export the symbol, so a module without it has no hooks and no warning. Blocked
// functions are checked against the name of `module`, e.g. `libc.so` for `libc*.so`.
export function resolveNativeHookInMatchingModule(inputHook: NativeSymbolHookDeclaration, module: Module, exports: ModuleExports): NativeHook[] {
  const hook = applyBlockedFunctions({ ...inputHook, module: module.name });
  if (!hook?.symbol) return [];
  try {
    if (hook.symbol.includes("*")) return resolveSymbolPattern(hook, module, exports);
    const symbolAddress = resolveSymbol(hook.symbol, module, exports);
    warnOnHighFrequencyLibcHook(hook);
    return [toNativeHook(hook, module, symbolAddress)];
  } catch (e) {
    logger.debug(e instanceof Error ? e.message : String(e));
    return [];
  }
}

function toNativeHook(inputHook: NativeHookDeclaration, module: Module, symbolAddress: NativePointer): NativeHook {
  return {
    module,
    moduleName: module.name,
    symbolName: inputHook.symbol,
    offset: inputHook.offset,
    symbolAddress,
    params: inputHook.params,
    returns: inputHook.returns,
    hookSettings: inputHook.hookSettings,
    decoderSettings: inputHook.decoderSettings,
  };
}

// One hook per matching function, without blocked functions. Of several names of one function (e.g. memcpy and
// memmove in some libcs), only the first, so a call is recorded once.
function resolveSymbolPattern(inputHook: NativeSymbolHookDeclaration, module: Module, exports: ModuleExports): NativeHook[] {
  const pattern = inputHook.symbol;
  const regExp = namePatternToRegExp(pattern);
  const addresses = new Set<string>();
  const hooks: NativeHook[] = [];
  for (const { name, address } of exports.functions()) {
    if (!regExp.test(name) || addresses.has(address.toString())) continue;
    const hook = applyBlockedFunctions({ ...inputHook, symbol: name });
    if (!hook) continue;
    addresses.add(address.toString());
    warnOnHighFrequencyLibcHook(hook);
    hooks.push(toNativeHook(hook, module, address));
  }
  if (hooks.length === 0) throw Error(`Skipping hook for '${pattern}'. No exported function of module '${module.name}' matches it.`);
  logger.debug(`${plural(hooks.length, "function")} of module '${module.name}' match '${pattern}'.`);
  return hooks;
}

// The address of `symbol` in `module`. Rejects the functions of the libraries `module` links, e.g. libc's `malloc`
// from libcutils.so: a hook on them records the calls from the whole process. Older Frida versions find these with
// findExportByName(), which then searches like dlsym(); newer ones (e.g. 17.30.1) only through the module's imports.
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
    const escapedName = module.name.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
    const callerFilter = `'^${escapedName}$'`;
    throw Error(
      `Skipping hook for '${symbol}'. Module '${module.name}' doesn't define it but links it from ${owner ? `'${owner}'` : "another library"}: hook it there${owner ? ` with 'module: ${owner}'` : ""}, and with 'callerFilter: [${callerFilter}]' for its calls from '${module.name}' only.`,
    );
  }
  return address;
}

function isInModule(address: NativePointer, module: Module): boolean {
  return address.compare(module.base) >= 0 && address.compare(module.base.add(module.size)) < 0;
}

// The file header at the start of a module, in its executable segment: Elf64_Ehdr or Elf32_Ehdr, or mach_header_64
const MODULE_HEADER =
  Process.platform === "darwin" ? { name: "Mach-O header", size: 0x20 } : { name: "ELF header", size: Process.pointerSize === 8 ? 0x40 : 0x34 };

// `module.base + offset`. Throws unless the address is inside the module and in a code section: patching
// data, e.g. with an offset from another build of the library, crashes the app.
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
  // a Mach-O module always has sections; its executable `__TEXT` segment also holds the load commands and constants
  if (Process.platform === "darwin") {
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
  // small libraries often map .rodata, .dynsym etc. into the executable segment of .text
  const section = sectionAt(module, address);
  if (section && !CODE_SECTION.test(section.name)) {
    throw Error(
      `Skipping hook for '${target}'. The offset points into the section '${section.name}', which holds data, not code; check that the offset is the function's address in this exact build and ABI of the library (e.g. from 'nm -D --defined-only ${module.name}').`,
    );
  }
  return address;
}
