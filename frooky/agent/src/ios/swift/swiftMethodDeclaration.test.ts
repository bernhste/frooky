import {
  isMangledSwiftSymbol,
  matchesSwiftMethodDeclaration,
  matchesSwiftMethodName,
  parseSwiftMethodSignature,
  returnsVoid,
  withoutStatic,
  withoutSymbolPrefix,
} from "./swiftMethodDeclaration";

describe("swiftMethodDeclaration", () => {
  const authenticate = { methodName: "authenticate", argLabels: ["user", "password"] };

  describe("matchesSwiftMethodDeclaration()", () => {
    it("matches every overload by the method name alone", () => {
      expect(matchesSwiftMethodDeclaration(authenticate, "authenticate")).toBe(true);
      expect(matchesSwiftMethodDeclaration(authenticate, "logout")).toBe(false);
    });

    it("matches one overload by its argument labels", () => {
      expect(matchesSwiftMethodDeclaration(authenticate, "authenticate(user:password:)")).toBe(true);
      expect(matchesSwiftMethodDeclaration(authenticate, "authenticate(user:)")).toBe(false);
      expect(matchesSwiftMethodDeclaration(authenticate, "authenticate(password:user:)")).toBe(false);
    });

    it("matches an unlabeled argument with `_` and a method without arguments with `()`", () => {
      expect(matchesSwiftMethodDeclaration({ methodName: "passString", argLabels: [""] }, "passString(_:)")).toBe(true);
      expect(matchesSwiftMethodDeclaration({ methodName: "logout", argLabels: [] }, "logout()")).toBe(true);
      expect(matchesSwiftMethodDeclaration({ methodName: "logout", argLabels: [] }, "logout(_:)")).toBe(false);
    });

    it("matches a `*` in the name against any characters", () => {
      expect(matchesSwiftMethodDeclaration({ methodName: "loadUser", argLabels: [] }, "load*")).toBe(true);
      expect(matchesSwiftMethodDeclaration({ methodName: "saveUser", argLabels: [] }, "load*")).toBe(false);
    });
  });

  describe("matchesSwiftMethodName()", () => {
    const passList = "MyApp.MastgTest.passList([Swift.String]) -> [Swift.String]";

    it("matches the method name of a demangled symbol, with or without argument labels", () => {
      expect(["passList", "passList(_:)", "pass*", "passString"].map((declaration) => matchesSwiftMethodName(passList, declaration))).toEqual([
        true,
        true,
        true,
        false,
      ]);
    });

    it("takes the method, not the type, of a generic type's symbol", () => {
      expect(matchesSwiftMethodName("MyApp.Box<Swift.Int>.get() -> Swift.Int", "get")).toBe(true);
      expect(matchesSwiftMethodName("MyApp.Box<Swift.Int>.get() -> Swift.Int", "Box")).toBe(false);
    });
  });

  describe("parseSwiftMethodSignature()", () => {
    it("parses the name, argument labels and types, and the return type", () => {
      expect(parseSwiftMethodSignature("MyApp.Api.check(_: Swift.Int, name: Swift.String) -> Swift.Bool")).toEqual({
        methodName: "check",
        argLabels: ["", "name"],
        argTypeNames: ["Swift.Int", "Swift.String"],
        retTypeName: "Swift.Bool",
      });
      expect(parseSwiftMethodSignature("static MyApp.Api.version() -> Swift.Int")).toEqual({
        methodName: "version",
        argLabels: [],
        argTypeNames: [],
        retTypeName: "Swift.Int",
      });
    });

    it("names a single unlabeled argument by its type alone, as the demangler writes it", () => {
      expect(parseSwiftMethodSignature("MASTestApp.MastgTest.passString(Swift.String) -> Swift.String")?.argLabels).toEqual([""]);
    });

    it("parses the symbols of Apple's frameworks: ownership, generic types and throws", () => {
      expect(parseSwiftMethodSignature("Foundation.URL.init(string: __shared Swift.String) -> Swift.Optional<Foundation.URL>")).toEqual({
        methodName: "init",
        argLabels: ["string"],
        argTypeNames: ["Swift.String"],
        retTypeName: "Swift.Optional<Foundation.URL>",
      });
      expect(
        parseSwiftMethodSignature("Foundation.Data.write(to: Foundation.URL, options: __C.NSDataWritingOptions) throws -> ()")?.argTypeNames,
      ).toEqual(["Foundation.URL", "__C.NSDataWritingOptions"]);
    });

    it("keeps brackets, closures and inout in the argument types", () => {
      expect(
        parseSwiftMethodSignature(
          "MyApp.Foo.bar(a: [Swift.String : Swift.Int], b: Swift.Dictionary<Swift.String, Swift.Int>, c: (Swift.Int, Swift.Bool) -> (), d: inout Swift.Int) -> ()",
        )?.argTypeNames,
      ).toEqual(["[Swift.String : Swift.Int]", "Swift.Dictionary<Swift.String, Swift.Int>", "(Swift.Int, Swift.Bool) -> ()", "inout Swift.Int"]);
    });

    it("takes the method's name before its generic parameters, and skips a type's generic arguments and extensions", () => {
      expect(parseSwiftMethodSignature("static MyApp.Api.check<A where A: Swift.Hashable>(A) -> A")).toMatchObject({
        methodName: "check",
        argTypeNames: ["A"],
      });
      expect(parseSwiftMethodSignature("MyApp.Box<Swift.Int>.get() -> Swift.Int")).toMatchObject({ methodName: "get", argTypeNames: [] });
      expect(
        parseSwiftMethodSignature(
          "(extension in Foundation):__C.NSTimer.TimerPublisher.__allocating_init(interval: Swift.Double) -> __C.NSTimer.TimerPublisher",
        ),
      ).toMatchObject({ methodName: "__allocating_init", argTypeNames: ["Swift.Double"] });
    });

    it("tells an async method and one that throws", () => {
      expect(parseSwiftMethodSignature("MyApp.Api.load(Swift.Int) async throws -> Swift.String")).toMatchObject({
        isAsync: true,
        throws: true,
        retTypeName: "Swift.String",
      });
      expect(parseSwiftMethodSignature("MyApp.Api.save(Swift.Int) throws(MyApp.SaveError) -> ()")).toMatchObject({
        throws: true,
        throwsTypedError: true,
        retTypeName: "()",
      });
      expect(parseSwiftMethodSignature("MyApp.Api.save(Swift.Int) throws -> ()")).not.toHaveProperty("throwsTypedError");
      expect(parseSwiftMethodSignature("MyApp.Api.count() -> Swift.Int")).not.toHaveProperty("throws");
    });

    it("returns undefined for a symbol without an argument list", () => {
      expect(parseSwiftMethodSignature("MyApp.Foo.name.getter : Swift.String")).toBeUndefined();
    });
  });

  it("returnsVoid() recognizes the demangler's `()`", () => {
    expect(returnsVoid({ methodName: "f", argLabels: [], argTypeNames: [], retTypeName: "()" })).toBe(true);
    expect(returnsVoid({ methodName: "f", argLabels: [], argTypeNames: [], retTypeName: "Swift.Int" })).toBe(false);
  });

  describe("isMangledSwiftSymbol()", () => {
    it("recognizes the mangled symbols of Swift 4 and 5, with and without the Mach-O prefix", () => {
      expect(isMangledSwiftSymbol("$s10MASTestApp9MastgTestV10passStringyS2SFZ")).toBe(true);
      expect(isMangledSwiftSymbol("_$s10MASTestApp9MastgTestV10passStringyS2SFZ")).toBe(true);
      expect(isMangledSwiftSymbol("$S5MyApp4UserV4nameSSvg")).toBe(true);
      expect(isMangledSwiftSymbol("_T05MyApp4UserV4nameSSvg")).toBe(true);
    });

    it("leaves method names alone", () => {
      expect(isMangledSwiftSymbol("passString")).toBe(false);
      expect(isMangledSwiftSymbol("passString(_:)")).toBe(false);
      expect(isMangledSwiftSymbol("pass*")).toBe(false);
    });
  });

  describe("withoutSymbolPrefix()", () => {
    it("drops the `_` of a Mach-O symbol only", () => {
      expect(withoutSymbolPrefix("_$s5MyApp3fooyyF")).toBe("$s5MyApp3fooyyF");
      expect(withoutSymbolPrefix("$s5MyApp3fooyyF")).toBe("$s5MyApp3fooyyF");
      expect(withoutSymbolPrefix("_T05MyApp3fooyyF")).toBe("_T05MyApp3fooyyF");
    });
  });

  describe("withoutStatic()", () => {
    it("puts the type name first", () => {
      expect(withoutStatic("static MASTestApp.MastgTest.passBool(Swift.Bool) -> Swift.Bool")).toBe(
        "MASTestApp.MastgTest.passBool(Swift.Bool) -> Swift.Bool",
      );
    });
  });
});
