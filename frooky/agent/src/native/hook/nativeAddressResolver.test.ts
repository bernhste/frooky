import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../../shared/defaultValues";
import { NativeHookDeclaration } from "../../shared/hook/hookDeclaration";
import { logger } from "../../shared/logger";
import { itOnAndroid, LIBC } from "../../shared/testSupport";
import { moduleExports, resolveNativeHook } from "./nativeAddressResolver";

const symbolHook = (module: string, symbol: string): NativeHookDeclaration => ({
  module,
  symbol,
  hookSettings: DEFAULT_HOOK_SETTINGS,
  decoderSettings: DEFAULT_BASE_DECODER_SETTINGS,
});

const variableMessage = (symbol: string) =>
  `Skipping hook for '${symbol}'. Module '${LIBC}' exports it as a variable, not as a function: a hook would overwrite its value.`;

// the warnings of resolveNativeHook() for `symbols` of the C library, and the symbols that resolved
function resolveInLibc(symbols: string[]): { warnings: string[]; resolved: string[] } {
  const libc = Process.getModuleByName(LIBC);
  const exports = moduleExports(libc, true);
  const warnSpy = spyOn(logger, "warn");
  const resolved: string[] = [];
  try {
    for (const symbol of symbols) {
      if (resolveNativeHook(symbolHook(LIBC, symbol), libc, exports) !== null) resolved.push(symbol);
    }
    return { warnings: warnSpy.mock.calls.map(([message]) => String(message)), resolved };
  } finally {
    warnSpy.mockRestore();
  }
}

describe("nativeAddressResolver", () => {
  describe("resolveNativeHook() of an exact symbol", () => {
    it("resolves an exported function without reading the export table", () => {
      const libc = Process.getModuleByName(LIBC);
      const enumerateExports = spyOn(libc, "enumerateExports");
      try {
        const hooks = resolveNativeHook(symbolHook(LIBC, "atoi"), libc, moduleExports(libc, true));

        expect(hooks?.[0].symbolAddress).toEqual(libc.getExportByName("atoi"));
        expect(enumerateExports).not.toHaveBeenCalled();
      } finally {
        enumerateExports.mockRestore();
      }
    });

    itOnAndroid("rejects every variable libc.so exports, in .data, .data.rel.ro and .bss", () => {
      const libc = Process.getModuleByName(LIBC);
      const sections = libc.enumerateSections();
      const sectionOf = (address: NativePointer) =>
        sections.find((s) => address.compare(s.address) >= 0 && address.compare(s.address.add(s.size)) < 0)?.name;
      const variables = libc.enumerateExports().filter((e) => e.type === "variable" && sectionOf(e.address) !== undefined);
      const variableSections = new Set(variables.map((e) => sectionOf(e.address)));
      // e.g. `optind` (initialized), `sys_siglist` (const pointers) and `environ` (zeroed)
      expect(variableSections).toContain(".data");
      expect(variableSections).toContain(".data.rel.ro");
      expect(variableSections).toContain(".bss");

      const { warnings, resolved } = resolveInLibc(variables.map((e) => e.name));

      expect(resolved).toEqual([]);
      expect(warnings).toEqual(variables.map((e) => variableMessage(e.name)));
    });

    it("resolves every function the C library exports, none of them as a variable", () => {
      const libc = Process.getModuleByName(LIBC);
      // without the functions it re-exports from another library, e.g. on Darwin
      const functions = libc
        .enumerateExports()
        .filter((e) => e.type === "function" && libc.base.compare(e.address) <= 0 && e.address.compare(libc.base.add(libc.size)) < 0)
        .map((e) => e.name);

      const { warnings, resolved } = resolveInLibc(functions);

      expect(warnings.filter((warning) => warning.includes("as a variable"))).toEqual([]);
      expect(functions.filter((name) => !resolved.includes(name))).toEqual([]);
    });

    itOnAndroid("reads the imports of a library once for every lookup of a symbol it links", () => {
      const libcutils = () => Process.getModuleByName("libcutils.so");
      const modules = [libcutils(), libcutils()];
      const spies = modules.map((module) => spyOn(module, "enumerateImports"));
      const warnSpy = spyOn(logger, "warn");
      try {
        for (const module of modules) {
          expect(resolveNativeHook(symbolHook("libcutils.so", "malloc"), module, moduleExports(module, true))).toBeNull();
          expect(resolveNativeHook(symbolHook("libcutils.so", "free"), module, moduleExports(module, true))).toBeNull();
        }

        expect(spies.reduce((calls, spy) => calls + spy.mock.calls.length, 0) <= 1).toBe(true);
        expect(warnSpy).toHaveBeenCalledTimes(4);
        expect(String(warnSpy.mock.calls[3][0])).toContain("Module 'libcutils.so' doesn't define it but links it from 'libc.so'");
      } finally {
        warnSpy.mockRestore();
        for (const spy of spies) spy.mockRestore();
      }
    });
  });
});
