import { LIBC } from "../shared/testSupport";
import type { HookedCode } from "./hookedCodeIndex";
import { HookedCodeIndex, INTERCEPTOR_PATCH_BYTES } from "./hookedCodeIndex";

const libc = Process.getModuleByName(LIBC);

// a hook on a libc function, as the native hook manager adds it
function libcHook(symbol: string): HookedCode {
  const address = libc.getExportByName(symbol);
  return { description: `${LIBC}!${symbol}`, address, module: libc, ranges: [{ start: address, size: INTERCEPTOR_PATCH_BYTES }] };
}

// a hook of a method in a libc module whose code is in memory outside any module, as the NativeCallback a swizzled
// Objective-C method points to
function swizzledHook(description: string, callback: NativePointer): HookedCode {
  const address = libc.getExportByName("atoi");
  return { description, address, module: libc, ranges: [{ start: callback, size: 16 }] };
}

describe("HookedCodeIndex", () => {
  describe("isInHookedCode()", () => {
    it("is true in the modules of the added hooks", () => {
      const index = new HookedCodeIndex<object>();
      expect(index.isInHookedCode(libc.base)).toBe(false);

      index.add({}, libcHook("atoi"));

      expect(index.isInHookedCode(libc.base)).toBe(true);
      expect(index.isInHookedCode(libc.base.add(libc.size - 1))).toBe(true);
      expect(index.isInHookedCode(libc.base.add(libc.size))).toBe(false);
      expect(index.isInHookedCode(Memory.alloc(8))).toBe(false);
    });

    it("is true in a hook's code outside a module, and only there", () => {
      const index = new HookedCodeIndex<object>();
      const callback = Memory.alloc(Process.pageSize);

      index.add({}, swizzledHook("-[Foo bar]", callback));

      expect(index.isInHookedCode(callback)).toBe(true);
      expect(index.isInHookedCode(callback.add(15))).toBe(true);
      expect(index.isInHookedCode(callback.add(16))).toBe(false);
    });

    it("looks up the module of a hook that doesn't name one", () => {
      const index = new HookedCodeIndex<object>();
      const { module, ...withoutModule } = libcHook("atoi");

      index.add({}, withoutModule);

      expect(index.isInHookedCode(module!.base)).toBe(true);
    });

    it("keeps a module as long as one of its hooks is installed", () => {
      const index = new HookedCodeIndex<object>();
      const atoi = {};
      const getenv = {};
      index.add(atoi, libcHook("atoi"));
      index.add(getenv, libcHook("getenv"));

      index.delete(atoi);
      expect(index.isInHookedCode(libc.base)).toBe(true);
      index.delete(getenv);
      expect(index.isInHookedCode(libc.base)).toBe(false);
    });

    it("forgets a deleted hook's code outside a module, but not another hook's", () => {
      const index = new HookedCodeIndex<object>();
      const first = {};
      const firstCallback = Memory.alloc(Process.pageSize);
      const secondCallback = Memory.alloc(Process.pageSize);
      index.add(first, { ...swizzledHook("-[Foo first]", firstCallback), module: null });
      index.add({}, { ...swizzledHook("-[Foo second]", secondCallback), module: null });

      index.delete(first);

      expect(index.has(first)).toBe(false);
      expect(index.isInHookedCode(firstCallback)).toBe(false);
      expect(index.isInHookedCode(secondCallback)).toBe(true);
    });

    it("replaces the code of a hook added again", () => {
      const index = new HookedCodeIndex<object>();
      const hook = {};
      const callback = Memory.alloc(Process.pageSize);
      index.add(hook, libcHook("atoi"));

      index.add(hook, { ...swizzledHook("-[Foo bar]", callback), module: null });

      expect(index.isInHookedCode(libc.base)).toBe(false);
      expect(index.isInHookedCode(callback)).toBe(true);
      index.delete(hook);
      expect(index.isInHookedCode(callback)).toBe(false);
    });
  });

  describe("describeHooksInModulesOf()", () => {
    it("describes the hooks in the modules of the addresses, once each", () => {
      const index = new HookedCodeIndex<object>();
      index.add({}, libcHook("atoi"));
      index.add({}, libcHook("getenv"));
      // another declaration on the same function
      index.add({}, libcHook("atoi"));

      expect(index.describeHooksInModulesOf([libc.base])).toEqual([`${LIBC}!atoi`, `${LIBC}!getenv`]);
      expect(index.describeHooksInModulesOf([Memory.alloc(8)])).toEqual([]);
    });

    it("describes the hook whose code outside a module is among the addresses", () => {
      const index = new HookedCodeIndex<object>();
      const callback = Memory.alloc(Process.pageSize);
      index.add({}, { ...swizzledHook("-[Foo bar]", callback), module: null });

      expect(index.describeHooksInModulesOf([callback.add(4)])).toEqual(["-[Foo bar]"]);
      expect(index.describeHooksInModulesOf([libc.base])).toEqual([]);
    });
  });

  describe("describeHookedFunctionAt()", () => {
    it("finds the hooked function at an address in its patched bytes", () => {
      const index = new HookedCodeIndex<object>();
      const atoi = libcHook("atoi");
      index.add({}, atoi);

      expect(index.describeHookedFunctionAt(atoi.address.add(4))).toBe(`${LIBC}!atoi`);
      expect(index.describeHookedFunctionAt(libc.getExportByName("getenv"))).toBeUndefined();
      expect(index.describeHookedFunctionAt(Memory.alloc(8))).toBeUndefined();
      // The first DebugSymbol.fromAddress() call on iOS Simulator indexes the dyld shared cache via CoreSymbolication.
    }, 120_000);

    it("finds the hook at an address in its code outside a module", () => {
      const index = new HookedCodeIndex<object>();
      const callback = Memory.alloc(Process.pageSize);
      index.add({}, swizzledHook("-[Foo bar]", callback));

      expect(index.describeHookedFunctionAt(callback)).toBe("-[Foo bar]");
    });

    it("finds the hooked function by its symbol beyond the patched bytes, also when no range is there", () => {
      const index = new HookedCodeIndex<object>();
      const callback = Memory.alloc(Process.pageSize);
      // its function is atoi, which runs below the callback
      index.add({}, swizzledHook("-[Foo bar]", callback));

      expect(index.describeHookedFunctionAt(libc.getExportByName("atoi"))).toBe("-[Foo bar]");
    });
  });
});
