import type { NamePattern } from "./namePattern";
import { compileClassPattern, compileNamePattern } from "./namePattern";

// `name` if `pattern` matches it, so a failing test shows the name
function matchOf(pattern: NamePattern, name: string): string | null {
  return pattern.test(name) ? name : null;
}

describe("compileNamePattern()", () => {
  it("matches '*' against any characters, also none", () => {
    const pattern = compileNamePattern("receive*Ref");

    expect(matchOf(pattern, "receiveRef")).toBe("receiveRef");
    expect(matchOf(pattern, "receiveIntRef")).toBe("receiveIntRef");
    expect(matchOf(pattern, "receive_uint_Ref")).toBe("receive_uint_Ref");
    expect(matchOf(pattern, "receiveRefs")).toBeNull();
    expect(matchOf(pattern, "xreceiveRef")).toBeNull();
  });

  it("matches other characters literally", () => {
    const pattern = compileNamePattern("lambda$on*$0");

    expect(matchOf(pattern, "lambda$onCreate$0")).toBe("lambda$onCreate$0");
    expect(matchOf(pattern, "lambda$onCreate$01")).toBeNull();
    expect(matchOf(compileNamePattern("foo.cold*"), "fooXcold")).toBeNull();
  });

  it("treats consecutive wildcards '**' the same as '*'", () => {
    const pattern = compileNamePattern("SSL_**");

    expect(matchOf(pattern, "SSL_read")).toBe("SSL_read");
    expect(matchOf(pattern, "SSL_write")).toBe("SSL_write");
    expect(matchOf(pattern, "SSL_")).toBe("SSL_");
    expect(matchOf(pattern, "other_SSL_read")).toBeNull();
  });

  it("needs each part of the pattern in its order, without overlaps", () => {
    const pattern = compileNamePattern("*ab*ba*");

    expect(matchOf(pattern, "abba")).toBe("abba");
    expect(matchOf(pattern, "xabxbax")).toBe("xabxbax");
    expect(matchOf(pattern, "aba")).toBeNull();
    expect(matchOf(pattern, "baab")).toBeNull();
    expect(matchOf(compileNamePattern("ab*ab"), "abxabxab")).toBe("abxabxab");
  });

  it("takes no longer with many wildcards", () => {
    const pattern = compileNamePattern("*a".repeat(12) + "*b");
    const name = "a".repeat(200);

    const start = Date.now();
    expect(matchOf(pattern, name)).toBeNull();
    expect(Date.now() - start).toBeLessThan(100);
  });
});

describe("compileClassPattern()", () => {
  it("matches a pattern without wildcards only against the exact string", () => {
    const pattern = compileClassPattern("org.owasp.mastestapp.MainActivity");

    expect(matchOf(pattern, "org.owasp.mastestapp.MainActivity")).toBe("org.owasp.mastestapp.MainActivity");
    expect(matchOf(pattern, "org.owasp.mastestapp.MainActivityOther")).toBeNull();
    expect(matchOf(pattern, "org.owasp.mastestapp.sub.MainActivity")).toBeNull();
  });

  it("matches '*' against exactly one dot-separated segment", () => {
    const pattern = compileClassPattern("org.owasp.*.HttpClient");

    expect(matchOf(pattern, "org.owasp.network.HttpClient")).toBe("org.owasp.network.HttpClient");
    expect(matchOf(pattern, "org.owasp.HttpClient")).toBeNull();
    expect(matchOf(pattern, "org.owasp.network.extra.HttpClient")).toBeNull();
  });

  it("does not let '*' cross package boundaries", () => {
    const pattern = compileClassPattern("org.*.HttpClient");

    expect(matchOf(pattern, "org.owasp.network.HttpClient")).toBeNull();
  });

  it("supports multiple wildcards in one pattern", () => {
    const pattern = compileClassPattern("org.*.*.HttpClient");

    expect(matchOf(pattern, "org.owasp.network.HttpClient")).toBe("org.owasp.network.HttpClient");
    expect(matchOf(pattern, "org.owasp.HttpClient")).toBeNull();
  });

  it("matches '**' across package boundaries", () => {
    const pattern = compileClassPattern("android.**");

    expect(matchOf(pattern, "android.R$attr")).toBe("android.R$attr");
    expect(matchOf(pattern, "android.content.Intent")).toBe("android.content.Intent");
    expect(matchOf(pattern, "android.app.Activity")).toBe("android.app.Activity");
    expect(matchOf(pattern, "android.os.storage.VolumeInfo")).toBe("android.os.storage.VolumeInfo");
    expect(matchOf(pattern, "com.android.Foo")).toBeNull();
  });

  it("matches '**' with zero or more intermediate package levels", () => {
    const pattern = compileClassPattern("org.owasp.**.HttpClient");

    expect(matchOf(pattern, "org.owasp.HttpClient")).toBe("org.owasp.HttpClient");
    expect(matchOf(pattern, "org.owasp.network.HttpClient")).toBe("org.owasp.network.HttpClient");
    expect(matchOf(pattern, "org.owasp.network.extra.HttpClient")).toBe("org.owasp.network.extra.HttpClient");
    expect(matchOf(pattern, "org.owasp.network.HttpClientOther")).toBeNull();
    expect(matchOf(pattern, "com.owasp.HttpClient")).toBeNull();
  });

  it("matches leading '**' with or without a package", () => {
    const pattern = compileClassPattern("**.HttpClient");

    expect(matchOf(pattern, "HttpClient")).toBe("HttpClient");
    expect(matchOf(pattern, "org.owasp.HttpClient")).toBe("org.owasp.HttpClient");
    expect(matchOf(pattern, "com.example.sub.HttpClient")).toBe("com.example.sub.HttpClient");
    expect(matchOf(pattern, "HttpClientOther")).toBeNull();
  });

  it("matches '**' alone against any class name", () => {
    const pattern = compileClassPattern("**");

    expect(matchOf(pattern, "MainActivity")).toBe("MainActivity");
    expect(matchOf(pattern, "android.content.Intent")).toBe("android.content.Intent");
  });

  it("supports combining '**' and '*'", () => {
    const pattern = compileClassPattern("android.**.Test*");

    expect(matchOf(pattern, "android.TestOne")).toBe("android.TestOne");
    expect(matchOf(pattern, "android.app.TestTwo")).toBe("android.app.TestTwo");
    expect(matchOf(pattern, "android.app.Test.Other")).toBeNull();
  });

  it("matches a '.' against the '$' of a nested class, next to any wildcard", () => {
    for (const pattern of ["a.Outer.*", "a.Outer$*", "a.*.Inner", "a.**.Inner", "**.Inner", "a.Outer.**", "*.Outer.Inner"]) {
      expect([pattern, compileClassPattern(pattern).test("a.Outer$Inner")]).toEqual([pattern, true]);
    }
    expect(matchOf(compileClassPattern("a.Outer.*"), "a.Outer")).toBeNull();
    expect(matchOf(compileClassPattern("a.Outer.*"), "a.OuterOther$Inner")).toBeNull();
  });

  it("matches a class without a name in Java only with its '$'", () => {
    expect(matchOf(compileClassPattern("a.Outer.*"), "a.Outer$1")).toBeNull();
    expect(matchOf(compileClassPattern("a.Outer$*"), "a.Outer$1")).toBe("a.Outer$1");
  });

  it("matches the characters of regular expressions literally", () => {
    const pattern = compileClassPattern("Outer$Inner");

    expect(matchOf(pattern, "Outer$Inner")).toBe("Outer$Inner");
    expect(matchOf(pattern, "OuterXInner")).toBeNull();
  });

  it("takes no longer with many wildcards", () => {
    const pattern = compileClassPattern("a**".repeat(12) + "b");
    const name = "a.".repeat(100);

    const start = Date.now();
    expect(matchOf(pattern, name)).toBeNull();
    expect(Date.now() - start).toBeLessThan(100);
  });
});
