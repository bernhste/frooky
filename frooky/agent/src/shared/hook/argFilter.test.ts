import type { ArgFilter } from "../frookySettings";
import { compileArgFilter } from "./argFilter";

function matches(filter: ArgFilter, value: unknown): boolean {
  return compileArgFilter(filter)(value);
}

describe("compileArgFilter()", () => {
  it("compares the whole value with equals", () => {
    expect(matches({ equals: 7 }, 7)).toBe(true);
    expect(matches({ equals: 7 }, 70)).toBe(false);
    expect(matches({ equals: -1 }, -1)).toBe(true);
    expect(matches({ equals: 1.5 }, 1.5)).toBe(true);
    expect(matches({ equals: "button_click" }, "button_click")).toBe(true);
    expect(matches({ equals: "button" }, "button_click")).toBe(false);
    expect(matches({ equals: "" }, "")).toBe(true);
    expect(matches({ equals: false }, false)).toBe(true);
    expect(matches({ equals: false }, true)).toBe(false);
  });

  it("compares 64-bit integers, which decoders return as text, exactly with equals", () => {
    expect(matches({ equals: 200 }, "200")).toBe(true);
    expect(matches({ equals: "9223372036854775807" }, "9223372036854775807")).toBe(true);
    expect(matches({ equals: "9223372036854775806" }, "9223372036854775807")).toBe(false);
  });

  it("compares a number decoded as hex with equals, as the number it shows", () => {
    expect(matches({ equals: 0xc }, "0xc")).toBe(true);
    expect(matches({ equals: 12 }, "0x0C")).toBe(true);
    expect(matches({ equals: 13 }, "0xc")).toBe(false);
    expect(matches({ equals: "0xc" }, "0xc")).toBe(true);
    expect(matches({ equals: "0xffffffffffffffff" }, "0xffffffffffffffff")).toBe(true);
    expect(matches({ not: { equals: 0 } }, "0x0")).toBe(false);
    expect(matches({ equals: 2 }, ["0x1", "0x2"])).toBe(true);
  });

  it("compares 32-bit integers by their bits with equals, signed or unsigned", () => {
    expect(matches({ equals: 0x80000000 }, -2147483648)).toBe(true);
    expect(matches({ equals: -2147483648 }, 2147483648)).toBe(true);
    expect(matches({ equals: 0xffffffff }, -1)).toBe(true);
    expect(matches({ equals: -1 }, "0xffffffff")).toBe(true);
    expect(matches({ equals: 0x7fffffff }, -2147483648)).toBe(false);
    // 64-bit integers are text
    expect(matches({ equals: 0x80000000 }, "-2147483648")).toBe(false);
  });

  it("compares a float with the decimal number it stands for", () => {
    const float = Math.fround;
    expect(matches({ equals: 3.14 }, float(3.14))).toBe(true);
    expect(matches({ equals: 3.14 }, float(3.15))).toBe(false);
    expect(matches({ equals: 3.14 }, 3.1400001)).toBe(false);
    // float(3.14) is above 3.14, float(0.7) below 0.7
    expect([float(3.14), float(3.15)].map((value) => matches({ max: 3.14 }, value))).toEqual([true, false]);
    expect([float(0.7), float(0.69)].map((value) => matches({ min: 0.7 }, value))).toEqual([true, false]);
    // whole numbers stay exact: float(2147483647) is 2147483648
    expect(matches({ equals: 2147483647 }, 2147483648)).toBe(false);
    expect(matches({ max: 2147483647 }, 2147483648)).toBe(false);
  });

  it("compares text with equals as it is, also if it looks like another way to write the number", () => {
    expect(["7", "007", "7.0"].map((value) => matches({ equals: 7 }, value))).toEqual([true, false, false]);
    expect(matches({ equals: "7" }, "0x7")).toBe(false);
  });

  it("includes both ends of min and max, and either can be left out", () => {
    const range = { min: 10, max: 34 };
    expect([9, 10, 20, 34, 35].map((value) => matches(range, value))).toEqual([false, true, true, true, false]);
    expect([9, 10, 35].map((value) => matches({ min: 10 }, value))).toEqual([false, true, true]);
    expect([9, 34, 35].map((value) => matches({ max: 34 }, value))).toEqual([true, true, false]);
    expect(matches({ min: 3.14 }, 3.14)).toBe(true);
  });

  it("compares 64-bit integers with min and max", () => {
    expect(matches({ min: 100 }, "200")).toBe(true);
    expect(matches({ max: 100 }, "200")).toBe(false);
    expect(matches({ max: -1 }, "-9223372036854775808")).toBe(true);
    expect(matches({ max: Number.MAX_SAFE_INTEGER }, "9007199254740992")).toBe(false);
    expect(matches({ min: 0 }, "18446744073709551615")).toBe(true);
  });

  it("matches only numbers with min and max", () => {
    for (const value of ["hello", "", "   ", "100abc", "0x", "0x7g", "0x48656c...", true, null, NaN]) {
      expect(matches({ min: 0 }, value)).toBe(false);
    }
  });

  it("compares a number decoded as hex with min and max", () => {
    expect(["0xc", "0x7f"].map((value) => matches({ min: 100 }, value))).toEqual([false, true]);
    expect(["0xc", "0x7f"].map((value) => matches({ max: 100 }, value))).toEqual([true, false]);
  });

  it("compares the start of the text with startsWith, also in numbers", () => {
    expect(matches({ startsWith: "button_" }, "button_click")).toBe(true);
    expect(matches({ startsWith: "button_" }, "a button_click")).toBe(false);
    expect(matches({ startsWith: "b.tton" }, "button")).toBe(false);
    expect(matches({ startsWith: "42" }, 4200)).toBe(true);
    expect(matches({ not: { startsWith: "/data/" } }, "/proc/self")).toBe(true);
  });

  it("finds text with contains and matches, also in numbers", () => {
    expect(matches({ contains: "token=" }, "https://mas.owasp.org/?token=abc")).toBe(true);
    expect(matches({ contains: "t.ken" }, "token")).toBe(false);
    expect(matches({ contains: "Token" }, "token")).toBe(false);
    expect(matches({ matches: "^button_" }, "button_click")).toBe(true);
    expect(matches({ matches: "^button_" }, "a button_click")).toBe(false);
    expect(matches({ matches: "^(3|5)$" }, 5)).toBe(true);
  });

  it("matches the opposite with not, including null", () => {
    expect([9, 10, 34, 35].map((value) => matches({ not: { min: 10, max: 34 } }, value))).toEqual([true, false, false, true]);
    expect(matches({ not: { equals: -1 } }, -1)).toBe(false);
    expect(matches({ not: { contains: "http" } }, "ftp://")).toBe(true);
    expect(matches({ equals: "null" }, null)).toBe(false);
    expect(matches({ not: { equals: "a" } }, null)).toBe(true);
  });

  it("matches a list if one of its elements matches", () => {
    const flags = ["O_WRONLY", "O_CREAT"];
    expect(matches({ equals: "O_CREAT" }, flags)).toBe(true);
    expect(matches({ equals: "O_RDWR" }, flags)).toBe(false);
    expect(matches({ not: { equals: "O_CREAT" } }, flags)).toBe(false);
    expect(matches({ not: { equals: "O_RDWR" } }, flags)).toBe(true);
    expect(matches({ contains: "" }, [])).toBe(false);
  });

  it("matches an object if one of its fields matches, but not by what these contain", () => {
    const fd = { fd: 42, path: "/data/user/0/app/files/token.txt" };
    expect(matches({ matches: "^/data/" }, fd)).toBe(true);
    expect(matches({ equals: 42 }, fd)).toBe(true);
    expect(matches({ contains: "path" }, fd)).toBe(false);
    expect(matches({ equals: "deep" }, { list: ["deep"] })).toBe(false);
  });

  it("matches the inner value of a value decoded with its runtime type", () => {
    const object = { type: "java.lang.String", name: "key", value: "token" };
    expect(matches({ equals: "token" }, object)).toBe(true);
    expect(matches({ contains: "String" }, object)).toBe(false);
    expect(matches({ equals: "token" }, [object])).toBe(true);
    expect(matches({ equals: "token" }, { key: object })).toBe(true);
  });

  it("compares the name of a constant by its number too, if it knows the constants", () => {
    const matchesNamed = (filter: ArgFilter, value: unknown) => compileArgFilter(filter, { NONE: 0, ONE: 1, TWO: 2 })(value);

    expect([{ equals: 1 }, { equals: "ONE" }, { min: 1 }, { startsWith: "O" }].map((filter) => matchesNamed(filter, "ONE"))).toEqual([
      true,
      true,
      true,
      true,
    ]);
    expect([{ equals: 2 }, { max: 0 }, { contains: "1" }, { not: { equals: 1 } }].map((filter) => matchesNamed(filter, "ONE"))).toEqual([
      false,
      false,
      false,
      false,
    ]);
    expect(matchesNamed({ equals: 2 }, ["ONE", "TWO"])).toBe(true);
    expect(matchesNamed({ equals: 7 }, 7)).toBe(true);
    expect(matches({ equals: 1 }, "ONE")).toBe(false);
  });

  it("throws for an invalid regular expression and for a min greater than max", () => {
    expect(() => compileArgFilter({ matches: "(?i)text" })).toThrow();
    expect(() => compileArgFilter({ not: { min: 34, max: 10 } })).toThrow("min 34 is greater than max 10");
  });
});
