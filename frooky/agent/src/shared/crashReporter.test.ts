import type { CrashHookLookup } from "./crashReporter";
import { combineCrashHookLookups, installCrashReporter, isReportableException } from "./crashReporter";

describe("isReportableException()", () => {
  it("reports an abort, e.g. ART's after a JNI error", () => {
    expect(isReportableException("abort", false)).toBe(true);
  });

  it("reports an illegal instruction, e.g. from a hook in the middle of an instruction", () => {
    expect(isReportableException("illegal-instruction", false)).toBe(true);
  });

  it("ignores access violations outside hooked code, which ART raises and handles itself", () => {
    expect(isReportableException("access-violation", false)).toBe(false);
  });

  it("reports access violations in a module with a hook or in a hook's code", () => {
    expect(isReportableException("access-violation", true)).toBe(true);
  });

  it("ignores breakpoints, e.g. from a debugger", () => {
    expect(isReportableException("breakpoint", false)).toBe(false);
  });
});

describe("installCrashReporter()", () => {
  it("installs no exception handler under V8", () => {
    const script = globalThis as unknown as { Script: { runtime: string } };
    const originalScript = script.Script;
    script.Script = { runtime: "V8" };
    const handlerSpy = spyOn(Process, "setExceptionHandler");
    try {
      installCrashReporter({ isInHookedCode: () => false, describeHooksInModulesOf: () => [], describeHookedFunctionAt: () => undefined }, () => {});
      expect(handlerSpy).not.toHaveBeenCalled();
    } finally {
      handlerSpy.mockRestore();
      script.Script = originalScript;
    }
  });
});

// a hook manager's lookup that knows one hook, `description`, at `address`
function lookupOf(description: string, address: NativePointer): CrashHookLookup {
  return {
    isInHookedCode: (other) => other.equals(address),
    describeHooksInModulesOf: (addresses) => (addresses.some((other) => other.equals(address)) ? [description] : []),
    describeHookedFunctionAt: (other) => (other.equals(address) ? description : undefined),
  };
}

describe("combineCrashHookLookups()", () => {
  const nativeAddress = ptr(0x1000);
  const objcAddress = ptr(0x2000);
  const combined = combineCrashHookLookups([lookupOf("libfoo.so!open", nativeAddress), lookupOf("-[Foo bar]", objcAddress)]);

  it("is in hooked code where any lookup is", () => {
    expect([combined.isInHookedCode(nativeAddress), combined.isInHookedCode(objcAddress), combined.isInHookedCode(ptr(0x3000))]).toEqual([
      true,
      true,
      false,
    ]);
  });

  it("describes the hooks of every lookup, once each", () => {
    const twice = combineCrashHookLookups([lookupOf("libfoo.so!open", nativeAddress), lookupOf("libfoo.so!open", nativeAddress)]);

    expect(combined.describeHooksInModulesOf([objcAddress, nativeAddress])).toEqual(["libfoo.so!open", "-[Foo bar]"]);
    expect(twice.describeHooksInModulesOf([nativeAddress])).toEqual(["libfoo.so!open"]);
  });

  it("finds the hooked function in any lookup", () => {
    expect([combined.describeHookedFunctionAt(objcAddress), combined.describeHookedFunctionAt(ptr(0x3000))]).toEqual(["-[Foo bar]", undefined]);
  });

  it("knows no hooks without lookups, e.g. with only Java hooks", () => {
    const none = combineCrashHookLookups([]);

    expect([none.isInHookedCode(nativeAddress), none.describeHooksInModulesOf([nativeAddress])]).toEqual([false, []]);
  });
});
