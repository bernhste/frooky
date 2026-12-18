import { CallerFilter } from "../frookySettings";
import { compileCallerFilter } from "../hook/callerFilter";
import {
  classNameCandidates,
  isSameTypeName,
  isTypeNameWithoutPackage,
  toFridaTypeName,
  toJavaCallerFilter,
  toJavaCallerPattern,
  toJavaTypeName,
} from "./inputJavaNames";

describe("toFridaTypeName()", () => {
  const CASES: [string, string][] = [
    ["boolean[]", "[Z"],
    ["byte[]", "[B"],
    ["char[]", "[C"],
    ["short[]", "[S"],
    ["int[]", "[I"],
    ["long[]", "[J"],
    ["float[]", "[F"],
    ["double[]", "[D"],
    ["int[][]", "[[I"],
    ["int...", "[I"],
    ["byte[]...", "[[B"],
    ["java.lang.String[]", "[Ljava.lang.String;"],
    ["java.lang.String...", "[Ljava.lang.String;"],
    ["java.lang.String[][]", "[[Ljava.lang.String;"],
    ["android.content.ClipData$Item[]", "[Landroid.content.ClipData$Item;"],
    ["android.content.ClipData.Item[]", "[Landroid.content.ClipData.Item;"],
  ];

  for (const [java, frida] of CASES) {
    it(`translates '${java}' to '${frida}' and keeps '${frida}'`, () => {
      expect(toFridaTypeName(java)).toBe(frida);
      expect(toFridaTypeName(frida)).toBe(frida);
    });
  }

  it("keeps primitives and classes", () => {
    for (const type of ["int", "java.lang.String", "android.content.ClipData$Item", "Outer.Inner"]) expect(toFridaTypeName(type)).toBe(type);
  });
});

describe("toJavaTypeName()", () => {
  it("writes arrays and nested classes as in Java", () => {
    const cases = [
      ["[Z", "boolean[]"],
      ["[B", "byte[]"],
      ["[C", "char[]"],
      ["[S", "short[]"],
      ["[I", "int[]"],
      ["[J", "long[]"],
      ["[F", "float[]"],
      ["[D", "double[]"],
      ["[[[I", "int[][][]"],
      ["[Ljava.lang.String;", "java.lang.String[]"],
      ["[La.Outer$Inner;", "a.Outer.Inner[]"],
      ["a.Outer$Middle$Inner", "a.Outer.Middle.Inner"],
    ];
    for (const [frida, java] of cases) expect(toJavaTypeName(frida)).toBe(java);
  });

  it("keeps other types, also of classes without a name in Java", () => {
    for (const type of [
      "int",
      "null",
      "byte[]",
      "a.Foo",
      "a.Outer$1",
      "a.Outer$run$1",
      "a.Outer$Inner$1",
      "a.Foo$$ExternalSyntheticLambda0",
      "$Proxy2",
      "a.b$c",
    ]) {
      expect(toJavaTypeName(type)).toBe(type);
    }
  });
});

describe("classNameCandidates()", () => {
  it("starts with the name as written, then nests from right to left", () => {
    expect(classNameCandidates("com.Redguard.bla.Main.Outer.Inner")).toEqual([
      "com.Redguard.bla.Main.Outer.Inner",
      "com.Redguard.bla.Main.Outer$Inner",
      "com.Redguard.bla.Main$Outer$Inner",
      "com.Redguard$bla$Main$Outer$Inner",
    ]);
    expect(classNameCandidates("android.content.SharedPreferences.Editor")).toEqual([
      "android.content.SharedPreferences.Editor",
      "android.content.SharedPreferences$Editor",
    ]);
  });

  it("has only the name as written if no segment before the last is capitalized", () => {
    for (const name of ["android.content.Intent", "a.b.c", "Main", "android.content.ClipData$Item"])
      expect(classNameCandidates(name)).toEqual([name]);
  });
});

describe("isSameTypeName()", () => {
  it("compares nested classes written with '.' or '$'", () => {
    expect(isSameTypeName("a.Outer.Inner", "a.Outer$Inner")).toBe(true);
    expect(isSameTypeName("[La.Outer.Inner;", "[La.Outer$Inner;")).toBe(true);
    expect(isSameTypeName("a.Outer.Inner", "a.Outer$Other")).toBe(false);
    expect(isSameTypeName("a.Outer.Inner", "[La.Outer$Inner;")).toBe(false);
  });
});

describe("isTypeNameWithoutPackage()", () => {
  it("compares the name without its package, also of nested classes and arrays", () => {
    expect(isTypeNameWithoutPackage("String", "java.lang.String")).toBe(true);
    expect(isTypeNameWithoutPackage("ClipData.Item", "android.content.ClipData$Item")).toBe(true);
    expect(isTypeNameWithoutPackage(toFridaTypeName("String[][]"), "[[Ljava.lang.String;")).toBe(true);
  });

  it("needs the whole name of the class", () => {
    expect(isTypeNameWithoutPackage("Item", "android.content.ClipData$Item")).toBe(false);
    expect(isTypeNameWithoutPackage("content.ClipData", "android.content.ClipData")).toBe(false);
    expect(isTypeNameWithoutPackage("String", "[Ljava.lang.String;")).toBe(false);
    expect(isTypeNameWithoutPackage("int", "java.lang.Integer")).toBe(false);
  });
});

describe("toJavaCallerPattern()", () => {
  const NESTED = "androidx.security.crypto.EncryptedSharedPreferences$Editor.putString";
  const matches = (pattern: string, caller: string) => new RegExp(toJavaCallerPattern(pattern)).test(caller);

  it("matches a class, a method, a nested class with '$' or '.' and a package", () => {
    expect(matches("org.owasp.mastestapp.MastgTest", "org.owasp.mastestapp.MastgTest.mastgTest")).toBe(true);
    expect(matches("org.owasp.mastestapp.VulnerableActivity.onActivityResult", "org.owasp.mastestapp.VulnerableActivity.onActivityResult")).toBe(
      true,
    );
    expect(matches("androidx.security.crypto.EncryptedSharedPreferences$Editor", NESTED)).toBe(true);
    expect(matches("androidx.security.crypto.EncryptedSharedPreferences.Editor", NESTED)).toBe(true);
    expect(matches("androidx.security.crypto.EncryptedSharedPreferences\\$Editor", NESTED)).toBe(true);
    expect(matches("org.owasp.mastestapp.*", "org.owasp.mastestapp.net.Client.send")).toBe(true);
    expect(matches("MastgTest$$ExternalSyntheticLambda0", "a.MastgTest$$ExternalSyntheticLambda0.run")).toBe(true);
    expect(matches("MastgTest$run$1", "a.MastgTest$run$1.invoke")).toBe(true);
  });

  it("matches constructors written as $init", () => {
    for (const pattern of ["Api.$init", "Api\\.$init", "Api\\.\\$init", "Api.$init$", "Api.<init>"]) {
      expect(matches(pattern, "a.Api.<init>")).toBe(true);
    }
    expect(matches("Api.$init", "a.Api.send")).toBe(false);
    expect(matches("Outer$initializer", "a.Outer$initializer.run")).toBe(true);
  });

  it("keeps regular expressions", () => {
    for (const pattern of ["^com\\.myapp\\.", "run$", "(foo$|bar)", "Outer\\$Inner", "Outer\\$Inner$", "^a\\\\b$", "[$]x"]) {
      expect(toJavaCallerPattern(pattern)).toBe(pattern);
    }
    expect(matches("MastgTest.run$", "a.MastgTest.runAll")).toBe(false);
  });
});

describe("toJavaCallerFilter()", () => {
  const matches = (filter: CallerFilter, caller: string) => compileCallerFilter(toJavaCallerFilter(filter)).matchesName(caller);
  const NESTED = "a.Outer$Inner.run";

  it("compares literal text, with '$' or '.' before a nested class", () => {
    for (const name of ["a.Outer$Inner.run", "a.Outer.Inner.run"]) {
      expect(matches({ equals: name }, NESTED)).toBe(true);
      expect(matches({ startsWith: name.slice(0, -4) }, NESTED)).toBe(true);
      expect(matches({ contains: name.slice(2) }, NESTED)).toBe(true);
    }
    expect(matches({ equals: "a.Outer.Inner" }, NESTED)).toBe(false);
    expect(matches({ startsWith: "Outer" }, NESTED)).toBe(false);
    expect(matches({ contains: "a.*" }, NESTED)).toBe(false);
    expect(matches({ contains: "a.Outer" }, "abOuter.run")).toBe(false);
  });

  it("matches constructors written as $init", () => {
    expect(matches({ equals: "a.Api.$init" }, "a.Api.<init>")).toBe(true);
    expect(matches({ startsWith: "a.Api.$init" }, "a.Api.send")).toBe(false);
  });

  it("converts the condition of 'not'", () => {
    expect(toJavaCallerFilter({ not: { matches: "Api.$init" } })).toEqual({ not: { matches: toJavaCallerPattern("Api.$init") } });
    expect(matches({ not: { equals: "a.Outer.Inner.run" } }, NESTED)).toBe(true);
  });
});

export {};
