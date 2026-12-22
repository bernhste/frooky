import { DEFAULT_DECODER_SETTINGS } from "../../shared/defaultValues";
import type { DecoderName } from "../../shared/frookySettings";
import type { DecoderSettings } from "../../shared/frookySettings";
import { NativeDecoderResolver } from "./nativeDecoderResolver";
import { isUtf16PointerType, NativeUtf16Decoder } from "./nativeUtf16Decoder";

// UTF-16LE code units of `text`, without a terminator unless it contains one
const utf16 = (text: string): NativePointer => {
  const buffer = Memory.alloc(text.length * 2 + 2);
  for (let i = 0; i < text.length; i++) buffer.add(i * 2).writeU16(text.charCodeAt(i));
  return buffer;
};

const decode = (value: NativePointer, args?: Record<string, unknown>, settings: Partial<DecoderSettings> = {}) =>
  new NativeUtf16Decoder({ type: "const jchar *", settings: { ...DEFAULT_DECODER_SETTINGS, ...settings } }).decode(value, args).value;

describe("NativeUtf16Decoder", () => {
  it("decodes a string up to its 0 code unit", () => {
    expect(decode(utf16("Grüße 📱\0rest"))).toBe("Grüße 📱");
  });

  it("decodes exactly the code units of the role length, also past a 0 unit", () => {
    expect(decode(utf16("abc\0de"), { length: 3 })).toBe("abc");
    expect(decode(utf16("ab\0cd"), { length: 5 })).toBe("ab\0cd");
  });

  it("skips the code units of the role offset", () => {
    expect(decode(utf16("--hello--\0"), { offset: 2, length: 5 })).toBe("hello");
    expect(decode(utf16("--hello\0"), { offset: 2 })).toBe("hello");
  });

  it("counts the role length and offset in bytes for a pointer to bytes, and in code units for any other", () => {
    const decodeAs = (type: string, args: Record<string, unknown>) =>
      new NativeUtf16Decoder({ type, settings: DEFAULT_DECODER_SETTINGS }).decode(utf16("--hello--"), args).value;
    for (const type of ["const void *", "char *", "uint8_t *"]) expect(decodeAs(type, { offset: 4, length: 10 })).toBe("hello");
    for (const type of ["uint16_t *", "char16_t *", "Unknown *"]) expect(decodeAs(type, { offset: 2, length: 5 })).toBe("hello");
    expect(decodeAs("void *", { length: 5 })).toBe("--");
  });

  it("cuts a string at maxLength code units, without splitting a surrogate pair", () => {
    expect(decode(utf16("abcdef\0"), undefined, { maxLength: 3 })).toBe("abc...");
    expect(decode(utf16("ab📱cd\0"), undefined, { maxLength: 3 })).toBe("ab...");
    expect(decode(utf16("abcdef"), { length: 6 }, { maxLength: 4 })).toBe("abcd...");
  });

  it("decodes a string that spans several pages", () => {
    const text = "0123456789abcdef".repeat(Process.pageSize / 8);
    expect(decode(utf16(text + "\0"), undefined, { maxLength: text.length })).toBe(text);
    expect(decode(utf16(text), { length: text.length }, { maxLength: text.length })).toBe(text);
  });

  it("decodes a string at an odd address across a page boundary", () => {
    const pages = Memory.alloc(2 * Process.pageSize);
    // the unit 'c' spans both pages
    const start = pages.add(Process.pageSize - 5);
    "abcde\0".split("").forEach((char, i) => start.add(i * 2).writeU16(char.charCodeAt(0)));
    expect(decode(start)).toBe("abcde");
  });

  it("ends a string without a 0 unit where readable memory ends", () => {
    const pages = Memory.alloc(2 * Process.pageSize);
    const lastPage = pages.add(Process.pageSize);
    const start = lastPage.sub(6);
    "abc".split("").forEach((char, i) => start.add(i * 2).writeU16(char.charCodeAt(0)));
    Memory.protect(lastPage, Process.pageSize, "---");
    try {
      expect(decode(start)).toBe("abc");
      expect(decode(start, { length: 10 })).toBe("abc");
    } finally {
      Memory.protect(lastPage, Process.pageSize, "rw-");
    }
  });

  it("decodes NULL as null, and an invalid length as null", () => {
    expect(decode(ptr(0))).toBeNull();
    expect(decode(utf16("abc\0"), { length: -1 })).toBeNull();
  });

  it("is the default decoder of UTF-16 pointer types, and of decoder: utf16", () => {
    const resolve = (type: string, decoder?: DecoderName) =>
      NativeDecoderResolver.resolveDecoder({ type, settings: { ...DEFAULT_DECODER_SETTINGS, decoder } }) instanceof NativeUtf16Decoder;
    expect(resolve("const char16_t *")).toBe(true);
    expect(resolve("jchar*")).toBe(true);
    expect(resolve("const UniChar *")).toBe(true);
    expect(resolve("UChar *")).toBe(true);
    expect(resolve("uint16_t *", "utf16")).toBe(true);
    // `uchar *` is `unsigned char *`
    expect(resolve("uchar *")).toBe(false);
    expect(resolve("wchar_t *")).toBe(false);
  });

  it("recognizes the UTF-16 pointer types", () => {
    expect(isUtf16PointerType("const unichar *")).toBe(true);
    expect(isUtf16PointerType("jchar **")).toBe(false);
    expect(isUtf16PointerType("jchar")).toBe(false);
  });
});
