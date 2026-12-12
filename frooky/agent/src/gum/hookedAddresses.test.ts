import { logger } from "../shared/logger";
import { LIBC } from "../shared/testSupport";
import { HookedAddresses } from "./hookedAddresses";
import { HookedCodeIndex, INTERCEPTOR_PATCH_BYTES } from "./hookedCodeIndex";

const libc = Process.getModuleByName(LIBC);
const atoi = libc.getExportByName("atoi");
const atol = libc.getExportByName("atol");

describe("HookedAddresses", () => {
  let warnSpy: Mock;

  beforeEach(() => {
    warnSpy = spyOn(logger, "warn");
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  describe("hooksOfOtherKindsAt()", () => {
    it("returns the hooks of other kinds on the same address, not those of the same kind or another address", () => {
      const index = new HookedAddresses();
      const [native, otherNative, objc, swiftElsewhere] = [{}, {}, {}, {}];
      index.add("native", native, atoi, `${LIBC}!atoi`);
      index.add("native", otherNative, atoi, `${LIBC}!atoi`);
      index.add("objc", objc, atoi, "-[Foo atoi]");
      index.add("swift", swiftElsewhere, atol, "Foo.atol()");

      expect(index.hooksOfOtherKindsAt(native)).toEqual([objc]);
      expect(index.hooksOfOtherKindsAt(objc)).toEqual([native, otherNative]);
      expect(index.hooksOfOtherKindsAt(swiftElsewhere)).toEqual([]);
    });

    it("forgets a deleted hook", () => {
      const index = new HookedAddresses();
      const [native, objc] = [{}, {}];
      index.add("native", native, atoi, `${LIBC}!atoi`);
      index.add("objc", objc, atoi, "-[Foo atoi]");
      index.delete(objc);

      expect(index.hooksOfOtherKindsAt(native)).toEqual([]);
      expect(index.hooksOfOtherKindsAt(objc)).toEqual([]);
    });

    it("moves a hook added again at another address", () => {
      const index = new HookedAddresses();
      const [native, objc] = [{}, {}];
      index.add("native", native, atoi, `${LIBC}!atoi`);
      index.add("objc", objc, atoi, "-[Foo atoi]");
      index.add("objc", objc, atol, "-[Foo atol]");

      expect(index.hooksOfOtherKindsAt(native)).toEqual([]);
    });
  });

  describe("add()", () => {
    it("warns when a hook of another kind is already on the same address", () => {
      const index = new HookedAddresses();
      index.add("native", {}, atoi, `${LIBC}!atoi`);
      index.add("native", {}, atoi, `${LIBC}!atoi_alias`);
      expect(warnSpy).not.toHaveBeenCalled();

      index.add("objc", {}, atoi, "-[Foo atoi]");

      expect(warnSpy.mock.calls.map((call) => String(call[0]))).toEqual([
        `-[Foo atoi] is the same function as ${LIBC}!atoi (${atoi}): each call is recorded once per hook.`,
      ]);
    });
  });
});

describe("HookedCodeIndex with a hook kind", () => {
  let warnSpy: Mock;

  beforeEach(() => {
    warnSpy = spyOn(logger, "warn");
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  it("adds and deletes its hooks in the shared address index", () => {
    const native = new HookedCodeIndex<object>("native");
    const objc = new HookedCodeIndex<object>("objc");
    const [nativeHook, secondNativeHook, objcHook] = [{}, {}, {}];
    const code = (description: string) => ({ description, address: atoi, module: libc, ranges: [{ start: atoi, size: INTERCEPTOR_PATCH_BYTES }] });
    try {
      native.add(nativeHook, code(`${LIBC}!atoi`));
      objc.add(objcHook, code("-[Foo atoi]"));
      expect(warnSpy.mock.calls.map((call) => String(call[0]))).toEqual([
        `-[Foo atoi] is the same function as ${LIBC}!atoi (${atoi}): each call is recorded once per hook.`,
      ]);

      objc.delete(objcHook);
      native.add(secondNativeHook, code(`${LIBC}!atoi`));
      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      native.delete(nativeHook);
      native.delete(secondNativeHook);
      objc.delete(objcHook);
    }
  });
});
