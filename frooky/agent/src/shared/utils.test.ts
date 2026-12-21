import { addEntry, addressHashCode, FilterMismatchError, formatHashCode, sleepMilliseconds, truncateString } from "./utils";

describe("addEntry()", () => {
  it("adds `__proto__` as an entry, not as the prototype", () => {
    const entries: Record<string, unknown> = {};

    addEntry(entries, "__proto__", "hidden");

    expect(JSON.stringify(entries)).toBe('{"__proto__":"hidden"}');
    expect(Object.getPrototypeOf(entries)).toBe(Object.prototype);
  });

  it("keeps both entries of equal keys", () => {
    const entries: Record<string, unknown> = {};

    addEntry(entries, "null", 1);
    addEntry(entries, "null", 2);
    addEntry(entries, "null", 3);

    expect(entries).toEqual({ null: 1, "null #2": 2, "null #3": 3 });
  });
});

describe("FilterMismatchError", () => {
  it("is an Error carrying the given message", () => {
    const error = new FilterMismatchError("mismatch");
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(FilterMismatchError);
    expect(error.message).toBe("mismatch");
  });

  it("can be thrown and matched via toThrow()", () => {
    expect(() => {
      throw new FilterMismatchError("boom");
    }).toThrow(new FilterMismatchError("boom"));
  });
});

describe("formatHashCode()", () => {
  it("formats a hash code as unsigned hex like Java's Integer.toHexString()", () => {
    expect(formatHashCode(0x1a2b)).toBe("1a2b");
    expect(formatHashCode(-1)).toBe("ffffffff");
    expect(formatHashCode(0)).toBe("0");
  });
});

describe("truncateString()", () => {
  it("keeps a string of at most limit characters unchanged", () => {
    expect(truncateString("abc", 3)).toBe("abc");
    expect(truncateString("", 3)).toBe("");
  });

  it("cuts a longer string to limit characters and appends an ellipsis", () => {
    expect(truncateString("abcdef", 3)).toBe("abc...");
  });

  it("drops a surrogate pair cut in half at the end", () => {
    // "a📱b": the emoji is 2 UTF-16 code units
    expect(truncateString("a📱b", 2)).toBe("a...");
    expect(truncateString("a📱b", 3)).toBe("a📱...");
  });
});

describe("sleepMilliseconds()", () => {
  it("resolves", async () => {
    await expect(sleepMilliseconds(1)).resolves.toBeUndefined();
  });

  it("waits at least the given number of milliseconds before resolving", async () => {
    const start = Date.now();
    await sleepMilliseconds(20);
    expect(Date.now() - start).toBeGreaterThan(14);
  });
});

describe("addressHashCode()", () => {
  it("XORs the upper and lower 32 bits, like Java's Long.hashCode()", () => {
    expect(addressHashCode(ptr("0x7b3c2a1f40"))).toBe("3c2a1f3b");
    expect(addressHashCode(ptr("0x100000002"))).toBe("3");
    expect(addressHashCode(ptr("0x1234"))).toBe("1234");
  });

  it("handles addresses with the top bit set", () => {
    expect(addressHashCode(ptr("0xffffffff00000000"))).toBe("ffffffff");
    expect(addressHashCode(ptr("0xffffffffffffffff"))).toBe("0");
  });
});
