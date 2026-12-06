import {
  countSwiftArguments,
  isMangledSwiftSymbol,
  matchesSwiftMethodDeclaration,
  matchesSwiftMethodName,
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

  describe("countSwiftArguments()", () => {
    it("counts the top-level arguments of a demangled symbol", () => {
      expect(countSwiftArguments("MyApp.Foo.bar(a: Swift.Int, b: [Swift.String : Swift.Int]) -> ()")).toBe(2);
      expect(countSwiftArguments("MyApp.Foo.bar() -> Swift.Bool")).toBe(0);
      expect(countSwiftArguments("MyApp.Foo.bar(Swift.Dictionary<Swift.String, Swift.Int>) -> ()")).toBe(1);
    });

    it("counts a closure argument as one", () => {
      expect(countSwiftArguments("MyApp.Foo.load(completion: (Swift.Int, Swift.Bool) -> ()) -> ()")).toBe(1);
    });

    it("returns undefined for a symbol without an argument list", () => {
      expect(countSwiftArguments("MyApp.Foo.name.getter : Swift.String")).toBeUndefined();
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
