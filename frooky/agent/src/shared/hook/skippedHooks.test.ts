import { collectSkippedHooks, declaredTargetFields, reportSkippedHook } from "./skippedHooks";

describe("collectSkippedHooks()", () => {
  const skipped = { kind: "native" as const, target: { module: "libc.so", symbol: "pthread_getspecific" }, reason: "hangs the app" };

  it("returns the hooks that were reported while it ran", () => {
    reportSkippedHook({ ...skipped, reason: "outside" });

    const collected = collectSkippedHooks(() => {
      reportSkippedHook(skipped);
      return 7;
    });

    reportSkippedHook({ ...skipped, reason: "outside" });
    expect(collected).toEqual({ result: 7, skipped: [skipped] });
  });

  it("stops collecting when the code throws", () => {
    expect(() =>
      collectSkippedHooks(() => {
        throw new Error("invalid");
      }),
    ).toThrow("invalid");

    expect(collectSkippedHooks(() => reportSkippedHook(skipped)).skipped).toEqual([skipped]);
  });
});

describe("declaredTargetFields()", () => {
  it("names a Java method by its class, its name and the types that choose the overload", () => {
    const declaration = {
      javaClass: "javax.crypto.Cipher",
      method: "getInstance",
      params: [{ type: "java.lang.String", name: "transformation" }],
      hookSettings: {},
    };

    expect(declaredTargetFields("java", declaration)).toEqual({
      javaClass: "javax.crypto.Cipher",
      method: "getInstance",
      params: ["java.lang.String"],
    });
    expect(declaredTargetFields("java", { javaClass: "javax.crypto.*", method: "*" })).toEqual({ javaClass: "javax.crypto.*", method: "*" });
  });

  it("names a native function by its module and its symbol or offset, without its parameters", () => {
    expect(declaredTargetFields("native", { module: "libc.so", symbol: "open", params: [{ type: "const char *" }] })).toEqual({
      module: "libc.so",
      symbol: "open",
    });
    expect(declaredTargetFields("native", { module: "libfoo.so", offset: "0x1a2b4" })).toEqual({ module: "libfoo.so", offset: "0x1a2b4" });
  });

  it("names an Objective-C method and a Swift method", () => {
    expect(declaredTargetFields("objc", { objcClass: "NSUserDefaults", method: "- setObject:forKey:" })).toEqual({
      objcClass: "NSUserDefaults",
      method: "- setObject:forKey:",
    });
    expect(declaredTargetFields("swift", { swiftType: "App.Vault", method: "store(_:)", params: [{ type: "Swift.String" }] })).toEqual({
      swiftType: "App.Vault",
      method: "store(_:)",
      params: ["Swift.String"],
    });
  });
});
