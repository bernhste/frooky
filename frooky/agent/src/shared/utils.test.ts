import {
  addressHashCode,
  bytesToString,
  base64ToBytes,
  decodeBase64Value,
  FilterMismatchError,
  formatBytes,
  formatHashCode,
  formatEventId,
  isoTimestamp,
  nextEventNumber,
  compileNamePattern,
  sleepMilliseconds,
  toAscii,
  toHex,
  toUtf8,
  trimIncompleteUtf8Tail,
  truncateString,
  tryUtf8Text,
  addEntry,
  compileClassPattern,
  NamePattern,
} from "./utils";

// `name` if `pattern` matches it, so a failing test shows the name
function matchOf(pattern: NamePattern, name: string): string | null {
  return pattern.test(name) ? name : null;
}

describe("Utils", () => {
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

  describe("formatEventId()", () => {
    const uuidv4 = () => formatEventId(nextEventNumber());

    it("should calculate a valid UUIDv4", () => {
      const uuid = uuidv4();

      // UUID v4 regex pattern
      const uuidV4Regex = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

      expect(uuid).toMatch(uuidV4Regex);
      expect(uuid).toHaveLength(36);
      expect(uuid[8]).toBe("-");
      expect(uuid[13]).toBe("-");
      expect(uuid[14]).toBe("4");
      expect(uuid[18]).toBe("-");
      expect(["8", "9", "a", "b"]).toContain(uuid[19]);
      expect(uuid[23]).toBe("-");
    });

    it("generates valid RFC 4122 UUIDs across multiple iterations", () => {
      const uuidV4Regex = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
      const seen = new Set<string>();
      for (let i = 0; i < 200; i++) {
        const u = uuidv4();
        expect(u).toMatch(uuidV4Regex);
        seen.add(u);
      }
      expect(seen.size).toBe(200);
    });

    it("generates a different value for each of many calls", () => {
      const ids = Array.from({ length: 10_000 }, uuidv4);
      expect(new Set(ids).size).toBe(ids.length);
    });

    it("generates different values on subsequent calls", () => {
      expect(uuidv4()).not.toBe(uuidv4());
    });
  });

  describe("isoTimestamp()", () => {
    it("formats a time like Date.toISOString(), also after another second", () => {
      for (const milliseconds of [0, 7, 999, 1000, 1798761599999, 1798761600000, 1798761600042, 1000]) {
        expect(isoTimestamp(milliseconds)).toBe(new Date(milliseconds).toISOString());
      }
    });
  });

  describe("toHex()", () => {
    it("converts bytes to a lowercase hex string prefixed with 0x", () => {
      const bytes = Uint8Array.from([0x00, 0xff, 0x10, 0xab]);
      expect(toHex(bytes)).toBe("0x00ff10ab");
    });

    it("returns '0x' for an empty array", () => {
      expect(toHex(new Uint8Array([]))).toBe("0x");
    });

    it("decodes only the given length and appends an ellipsis when truncated", () => {
      const bytes = Uint8Array.from([0x00, 0xff, 0x10, 0xab]);
      expect(toHex(bytes, 2)).toBe("0x00ff...");
    });

    it("does not append an ellipsis when length matches or exceeds the array length", () => {
      const bytes = Uint8Array.from([0x00, 0xff, 0x10, 0xab]);
      expect(toHex(bytes, 4)).toBe("0x00ff10ab");
      expect(toHex(bytes, 10)).toBe("0x00ff10ab");
    });

    it("throws a RangeError for a negative length", () => {
      const bytes = Uint8Array.from([0x00]);
      expect(() => toHex(bytes, -1)).toThrow("Length cannot be negative");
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

  describe("trimIncompleteUtf8Tail()", () => {
    it("keeps bytes whose last character is complete", () => {
      const bytes = new Uint8Array([0x61, 0xc3, 0xbc]); // "aü"
      expect(Array.from(trimIncompleteUtf8Tail(bytes))).toEqual([0x61, 0xc3, 0xbc]);
    });

    it("removes a 2-byte character missing its continuation byte", () => {
      expect(Array.from(trimIncompleteUtf8Tail(new Uint8Array([0x61, 0xc3])))).toEqual([0x61]);
    });

    it("removes a 4-byte character missing its last continuation byte", () => {
      // "a🙂" is 0x61 0xf0 0x9f 0x99 0x82
      expect(Array.from(trimIncompleteUtf8Tail(new Uint8Array([0x61, 0xf0, 0x9f, 0x99])))).toEqual([0x61]);
    });

    it("keeps plain ASCII and empty input unchanged", () => {
      expect(Array.from(trimIncompleteUtf8Tail(new Uint8Array([0x61, 0x62])))).toEqual([0x61, 0x62]);
      expect(Array.from(trimIncompleteUtf8Tail(new Uint8Array([])))).toEqual([]);
    });
  });

  describe("toUtf8()", () => {
    it("decodes multi-byte characters and cuts at `length` characters", () => {
      const bytes = new Uint8Array([0x61, 0xc3, 0xbc, 0xf0, 0x9f, 0x99, 0x82, 0x62]); // "aü🙂b"
      expect(toUtf8(bytes)).toBe("aü🙂b");
      expect(toUtf8(bytes, 3)).toBe("aü🙂...");
    });

    it("decodes a string of more characters than a function call takes arguments", () => {
      const text = "aü🙂".repeat(100_000);
      const bytes = new Uint8Array(text.length * 3);
      let length = 0;
      for (const char of text) {
        const encoded = char === "a" ? [0x61] : char === "ü" ? [0xc3, 0xbc] : [0xf0, 0x9f, 0x99, 0x82];
        bytes.set(encoded, length);
        length += encoded.length;
      }

      expect(toUtf8(bytes.subarray(0, length))).toBe(text);
      expect(toUtf8(bytes.subarray(0, length), 200_000)).toBe(Array.from(text).slice(0, 200_000).join("") + "...");
    });
  });

  describe("bytesToString()", () => {
    it("decodes printable ASCII, also more bytes than a function call takes arguments", () => {
      expect(bytesToString(new Uint8Array([]))).toBe("");
      expect(bytesToString(new Uint8Array([0x7e, 0x20, 0x09, 0x0a, 0x0d]))).toBe("~ \t\n\r");
      expect(bytesToString(new Uint8Array(100_000).fill(0x61))).toBe("a".repeat(100_000));
    });

    it("decodes UTF-8, and replaces other bytes that aren't printable ASCII by a dot", () => {
      expect(bytesToString(new Uint8Array([0x61, 0xc3, 0xbc, 0xf0, 0x9f, 0x99, 0x82]))).toBe("aü🙂");
      expect(bytesToString(new Uint8Array([0x61, 0x00, 0x1b, 0x7f, 0x62]))).toBe("a...b");
      expect(bytesToString(new Uint8Array([0x61, 0xe9, 0x62]))).toBe("a.b");
    });
  });

  describe("toAscii()", () => {
    it("decodes printable bytes to their ASCII characters", () => {
      const bytes = Uint8Array.from([72, 101, 108, 108, 111]); // "Hello"
      expect(toAscii(bytes)).toBe("Hello");
    });

    it("replaces non-printable bytes with the default placeholder and keeps tab/newline/CR", () => {
      const bytes = Uint8Array.from([72, 0, 9, 10, 13, 127, 32, 126]);
      expect(toAscii(bytes)).toBe("H.\t\n\r. ~");
    });

    it("uses a custom placeholder for non-printable bytes", () => {
      const bytes = Uint8Array.from([72, 0, 105]);
      expect(toAscii(bytes, Infinity, "?")).toBe("H?i");
    });

    it("decodes only the given length and appends an ellipsis when truncated", () => {
      const bytes = Uint8Array.from([72, 101, 108, 108, 111]); // "Hello"
      expect(toAscii(bytes, 3)).toBe("Hel...");
    });

    it("throws a RangeError for a negative length", () => {
      const bytes = Uint8Array.from([72]);
      expect(() => toAscii(bytes, -1)).toThrow("Length cannot be negative");
    });
  });

  describe("tryUtf8Text() and formatBytes()", () => {
    it("decodes printable ASCII and multi-byte UTF-8 in auto mode, and empty bytes as empty string", () => {
      expect(tryUtf8Text(new Uint8Array([]))).toBe("");
      expect(formatBytes(new Uint8Array([]), "auto")).toBe("");
      expect(formatBytes(Uint8Array.from([0x48, 0x69, 0x09, 0x0a, 0x0d]), "auto")).toBe("Hi\t\n\r");
      expect(formatBytes(Uint8Array.from([0x67, 0x72, 0xc3, 0xbc, 0x65, 0x7a, 0x69, 0x20, 0xf0, 0x9f, 0x99, 0x82]), "auto")).toBe("grüezi 🙂");
    });

    it("falls back to hex in auto mode on control bytes, C1 controls, and invalid UTF-8", () => {
      expect(formatBytes(Uint8Array.from([0x48, 0x00, 0x69]), "auto")).toBe("0x480069");
      expect(formatBytes(Uint8Array.from([0x7f]), "auto")).toBe("0x7f");
      expect(formatBytes(Uint8Array.from([0xc2, 0x80]), "auto")).toBe("0xc280");
      expect(formatBytes(Uint8Array.from([0xc0, 0xaf]), "auto")).toBe("0xc0af");
      expect(formatBytes(Uint8Array.from([0xed, 0xa0, 0x80]), "auto")).toBe("0xeda080");
      expect(formatBytes(Uint8Array.from([0x61, 0xff]), "auto")).toBe("0x61ff");
    });

    it("formats hex and string modes, keeping empty hex as 0x", () => {
      const text = Uint8Array.from([0x66, 0x72, 0x6f]);
      const mixed = Uint8Array.from([0x00, 0x48, 0x69, 0xff]);
      expect(formatBytes(new Uint8Array([]), "hex")).toBe("0x");
      expect(formatBytes(new Uint8Array([]), "string")).toBe("");
      expect(formatBytes(text, "hex")).toBe("0x66726f");
      expect(formatBytes(mixed, "string")).toBe(".Hi.");
    });

    it("trims a cut multi-byte UTF-8 tail when truncated, without hiding invalid trailing bytes", () => {
      expect(formatBytes(Uint8Array.from([0x61, 0xc3]), "auto", true)).toBe("a...");
      expect(formatBytes(Uint8Array.from([0x61, 0xc0]), "auto", true)).toBe("0x61c0...");
      expect(formatBytes(Uint8Array.from([0x61, 0xf5]), "auto", true)).toBe("0x61f5...");
      expect(formatBytes(Uint8Array.from([0x00, 0xc3]), "auto", true)).toBe("0x00c3...");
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

  describe("base64ToBytes()", () => {
    it("decodes standard padded base64 strings", () => {
      // "Hello World" -> "SGVsbG8gV29ybGQ="
      expect(Array.from(base64ToBytes("SGVsbG8gV29ybGQ="))).toEqual([72, 101, 108, 108, 111, 32, 87, 111, 114, 108, 100]);
      // "M" -> "TQ=="
      expect(Array.from(base64ToBytes("TQ=="))).toEqual([77]);
      // "Ma" -> "TWE="
      expect(Array.from(base64ToBytes("TWE="))).toEqual([77, 97]);
      // "Man" -> "TWFu"
      expect(Array.from(base64ToBytes("TWFu"))).toEqual([77, 97, 110]);
    });

    it("decodes unpadded base64 strings", () => {
      expect(Array.from(base64ToBytes("SGVsbG8gV29ybGQ"))).toEqual([72, 101, 108, 108, 111, 32, 87, 111, 114, 108, 100]);
      expect(Array.from(base64ToBytes("TQ"))).toEqual([77]);
      expect(Array.from(base64ToBytes("TWE"))).toEqual([77, 97]);
    });

    it("decodes URL-safe base64 strings (- and _)", () => {
      // 0xfb, 0xff, 0xfe in base64: "+//+" or url-safe "-__-"
      expect(Array.from(base64ToBytes("-__-"))).toEqual([0xfb, 0xff, 0xfe]);
      expect(Array.from(base64ToBytes("+//+"))).toEqual([0xfb, 0xff, 0xfe]);
    });

    it("ignores whitespace", () => {
      expect(Array.from(base64ToBytes("  SGVs\r\n bG8= \t"))).toEqual([72, 101, 108, 108, 111]);
    });

    it("decodes an empty string to an empty byte array", () => {
      expect(Array.from(base64ToBytes(""))).toEqual([]);
      expect(Array.from(base64ToBytes("   "))).toEqual([]);
    });

    it("throws an error for invalid base64 characters", () => {
      expect(() => base64ToBytes("SGVsbG8*")).toThrow("Invalid base64 character");
    });

    it("throws an error for invalid base64 string length", () => {
      expect(() => base64ToBytes("A")).toThrow("Invalid base64 string length");
      expect(() => base64ToBytes("AAAAA")).toThrow("Invalid base64 string length");
    });

    it("throws an error for characters outside of Latin-1", () => {
      expect(() => base64ToBytes("€€€€")).toThrow("Invalid base64 character");
      expect(() => base64ToBytes("SGVs中中中中")).toThrow("Invalid base64 character");
    });

    it("throws an error for padding that isn't at the end of a full block", () => {
      expect(() => base64ToBytes("TQ===")).toThrow("Invalid base64 padding");
      expect(() => base64ToBytes("TQ=")).toThrow("Invalid base64 padding");
      expect(() => base64ToBytes("TQ==TQ==")).toThrow("Invalid base64 character");
    });

    it("throws an error for mixed standard and URL-safe alphabets", () => {
      expect(() => base64ToBytes("+_-/")).toThrow("mixes the standard and URL-safe alphabets");
    });
  });

  describe("decodeBase64Value()", () => {
    it("decodes printable text as text", () => {
      expect(decodeBase64Value("SGVsbG8gV29ybGQ=", 100)).toBe("Hello World");
      expect(decodeBase64Value("Z3LDvGV6aSDwn5mC", 100)).toBe("grüezi 🙂");
    });

    it("decodes binary data as hex", () => {
      // the bytes 0x00 to 0x0f, e.g. a key
      expect(decodeBase64Value("AAECAwQFBgcICQoLDA0ODw==", 100)).toBe("0x000102030405060708090a0b0c0d0e0f");
    });

    it("cuts the decoded bytes at maxLength and appends an ellipsis", () => {
      expect(decodeBase64Value("SGVsbG8gV29ybGQ=", 5)).toBe("Hello...");
      expect(decodeBase64Value("AAECAwQFBgcICQoLDA0ODw==", 4)).toBe("0x00010203...");
      expect(decodeBase64Value("SGVsbG8=", 5)).toBe("Hello");
    });

    it("drops a multi-byte character cut at maxLength", () => {
      // "grü": the ü is 2 bytes, the third and fourth byte
      expect(decodeBase64Value("Z3LDvGV6aSDwn5mC", 3)).toBe("gr...");
    });

    it("decodes only the full blocks of a truncated input and appends an ellipsis", () => {
      expect(decodeBase64Value("SGVsbG8gV29y", 100, true)).toBe("Hello Wor...");
      expect(decodeBase64Value("SGVsbG8gV2", 100, true)).toBe("Hello ...");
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
});

export {};
