import { base64ToBytes, bytesToString, decodeBase64Value, formatBytes, toAscii, toHex, trimIncompleteUtf8Tail, tryUtf8Text } from "./bytes";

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

describe("bytesToString()", () => {
  it("decodes characters of one to four bytes", () => {
    const bytes = new Uint8Array([0x61, 0xc3, 0xbc, 0xf0, 0x9f, 0x99, 0x82, 0x62]); // "aü🙂b"
    expect(bytesToString(bytes)).toBe("aü🙂b");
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

    expect(bytesToString(bytes.subarray(0, length))).toBe(text);
  });

  it("rejects overlong encodings, surrogates, too large code points and cut characters", () => {
    for (const bytes of [
      [0xc0, 0xaf],
      [0xe0, 0x80, 0xaf],
      [0xf0, 0x80, 0x80, 0xaf],
      [0xed, 0xa0, 0x80],
      [0xf4, 0x90, 0x80, 0x80],
      [0xe2, 0x82],
    ]) {
      expect(bytesToString(new Uint8Array(bytes))).toBe(".".repeat(bytes.length));
      expect(tryUtf8Text(new Uint8Array(bytes))).toBeNull();
    }
  });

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
