import type { SwiftGenericShape } from "./swiftGenerics";
import { buildGenericSpecialization, genericParamName, mentionsGenericSwiftParam, substituteGenericSwiftParams } from "./swiftGenerics";

describe("swiftGenerics", () => {
  it("names generic parameters by depth and index as Swift's demangler does", () => {
    expect([genericParamName(0, 0), genericParamName(0, 1), genericParamName(1, 0), genericParamName(1, 1), genericParamName(2, 1)]).toEqual([
      "A",
      "B",
      "A1",
      "B1",
      "B2",
    ]);
  });

  it("detects generic parameter tokens without matching module-qualified nominal types", () => {
    expect([
      mentionsGenericSwiftParam("A"),
      mentionsGenericSwiftParam("Swift.Optional<A1>"),
      mentionsGenericSwiftParam("A.Element"),
      mentionsGenericSwiftParam("CryptoKit.AES.GCM"),
      mentionsGenericSwiftParam("Foundation.Data"),
    ]).toEqual([true, true, true, false, false]);
  });

  it("substitutes generic parameters in simple and composite types", () => {
    const map = new Map([
      ["A", "CryptoKit.SHA256"],
      ["A1", "Foundation.Data"],
    ]);

    expect([
      substituteGenericSwiftParams("A1", map),
      substituteGenericSwiftParams("Swift.Optional<A1>", map),
      substituteGenericSwiftParams("CryptoKit.HashedAuthenticationCode<A>", map),
      substituteGenericSwiftParams("CryptoKit.AES.GCM", map),
    ]).toEqual(["Foundation.Data", "Swift.Optional<Foundation.Data>", "CryptoKit.HashedAuthenticationCode<CryptoKit.SHA256>", "CryptoKit.AES.GCM"]);
  });

  it("builds specializations for generic methods on plain and generic types", () => {
    const methodOnly: SwiftGenericShape = {
      moduleName: "CryptoKit",
      segments: [
        { name: "AES", isGeneric: false },
        { name: "GCM", isGeneric: false },
      ],
      genericDepthCount: 0,
      ownParamCount: 1,
      depthParamHints: [],
    };
    const hmacMethod: SwiftGenericShape = {
      moduleName: "CryptoKit",
      segments: [{ name: "HMAC", isGeneric: true }],
      genericDepthCount: 1,
      ownParamCount: 1,
      depthParamHints: [1],
    };

    const seal = buildGenericSpecialization("CryptoKit.AES.GCM", methodOnly, ["Foundation.Data"])!;
    const hmac = buildGenericSpecialization("CryptoKit.HMAC", hmacMethod, ["CryptoKit.SHA256", "Foundation.Data"])!;

    expect([seal.swiftType, Object.fromEntries(seal.typeMap)]).toEqual(["CryptoKit.AES.GCM", { A: "Foundation.Data" }]);
    expect([hmac.swiftType, Object.fromEntries(hmac.typeMap)]).toEqual([
      "CryptoKit.HMAC<CryptoKit.SHA256>",
      { A: "CryptoKit.SHA256", A1: "Foundation.Data" },
    ]);
  });
});
