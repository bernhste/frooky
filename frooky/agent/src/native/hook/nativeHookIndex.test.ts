import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../../shared/defaultValues";
import { NativeHook } from "./nativeHook";
import { NativeHookIndex } from "./nativeHookIndex";
import { LIBC } from "../../shared/testSupport";

const libc = Process.getModuleByName(LIBC);

function libcHook(symbol: string): NativeHook {
  return {
    module: libc,
    moduleName: libc.name,
    symbolName: symbol,
    symbolAddress: libc.getExportByName(symbol),
    hookSettings: DEFAULT_HOOK_SETTINGS,
    decoderSettings: DEFAULT_BASE_DECODER_SETTINGS,
  };
}

describe("NativeHookIndex", () => {
  it("knows the modules of the added hooks", () => {
    const index = new NativeHookIndex();
    const notInAnyModule = Memory.alloc(8);
    expect(index.isInHookedModule(libc.base)).toBe(false);

    index.add(libcHook("atoi"));

    expect(index.isInHookedModule(libc.base)).toBe(true);
    expect(index.isInHookedModule(libc.base.add(libc.size))).toBe(false);
    expect(index.isInHookedModule(notInAnyModule)).toBe(false);
  });

  it("describes the hooks in the modules of the addresses", () => {
    const index = new NativeHookIndex();
    index.add(libcHook("atoi"));
    index.add(libcHook("getenv"));

    expect(index.describeHooksInModulesOf([libc.base])).toEqual([`${LIBC}!atoi`, `${LIBC}!getenv`]);
    expect(index.describeHooksInModulesOf([Memory.alloc(8)])).toEqual([]);
  });

  it("finds the hooked function at an address in its patched bytes", () => {
    const index = new NativeHookIndex();
    const atoi = libcHook("atoi");
    index.add(atoi);

    expect(index.describeHookedFunctionAt(atoi.symbolAddress.add(4))).toBe(`${LIBC}!atoi`);
    expect(index.describeHookedFunctionAt(libc.getExportByName("getenv"))).toBeUndefined();
  });

  it("forgets deleted hooks", () => {
    const index = new NativeHookIndex();
    const atoi = libcHook("atoi");
    index.add(atoi);

    index.delete(atoi);

    expect(index.has(atoi)).toBe(false);
    expect(index.isInHookedModule(libc.base)).toBe(false);
  });
});
