import ObjC from "frida-objc-bridge";
import type { SwiftValue } from "../swiftArgLocator";
import { DEFAULT_DECODER_SETTINGS } from "../../../shared/defaultValues";
import { DecoderSettings } from "../../../shared/frookySettings";
import { utf8Bytes } from "../../../shared/testSupport";
import { SwiftDecoderResolver } from "./swiftDecoderResolver";
import { readSwiftString } from "./swiftDecoders";

// The decoders only read the value's handle, so they get crafted memory instead of values of the Swift bridge
const instance = (handle: NativePointer) => ({ handle }) as unknown as SwiftValue;

const decoderFor = (type: string, settings: Partial<DecoderSettings> = {}) =>
  SwiftDecoderResolver.resolveDecoder({ type, settings: { ...DEFAULT_DECODER_SETTINGS, ...settings } });

const decode = (type: string, handle: NativePointer, settings: Partial<DecoderSettings> = {}) => decoderFor(type, settings).decode(instance(handle));

// a `Swift.String` of its two words
function swiftString(countAndFlags: bigint, object: bigint): NativePointer {
  const handle = Memory.alloc(16);
  handle.writeU64(uint64(countAndFlags.toString()));
  handle.add(8).writeU64(uint64(object.toString()));
  return handle;
}

// up to 15 UTF-8 bytes inline, the count in bits 56-59 of the second word, flags immortal, ASCII and small
function smallString(text: string): NativePointer {
  const bytes = utf8Bytes(text);
  let first = 0n;
  let second = (0xen << 60n) | (BigInt(bytes.length) << 56n);
  bytes.forEach((byte, i) => {
    if (i < 8) first |= BigInt(byte) << BigInt(i * 8);
    else second |= BigInt(byte) << BigInt((i - 8) * 8);
  });
  return swiftString(first, second);
}

// Memory.alloc() frees its memory once its NativePointer is garbage collected, but a string only keeps the address
const storages: NativePointer[] = [];

// the UTF-8 bytes follow the 32 byte header of the storage object
function nativeString(text: string): NativePointer {
  const bytes = utf8Bytes(text);
  const storage = Memory.alloc(32 + bytes.length);
  storages.push(storage);
  storage.add(32).writeByteArray(bytes);
  return swiftString(BigInt(bytes.length), BigInt(storage.toString()));
}

const pointerOf = (write: (p: NativePointer) => void): NativePointer => {
  const p = Memory.alloc(8);
  write(p);
  return p;
};

describe("readSwiftString", () => {
  it("reads a small string from both words", () => {
    expect(readSwiftString(smallString("abc"), 100)).toBe("abc");
    expect(readSwiftString(smallString("Welcome OWASP"), 100)).toBe("Welcome OWASP");
    expect(readSwiftString(smallString(""), 100)).toBe("");
  });

  it("reads a native large string from its storage object", () => {
    expect(readSwiftString(nativeString("Welcome OWASP MASCon"), 100)).toBe("Welcome OWASP MASCon");
  });

  it("reads at most maxItems bytes of a native large string", () => {
    expect(readSwiftString(nativeString("Welcome OWASP MASCon"), 7)).toBe("Welcome...");
  });

  it("doesn't cut a multi-byte character", () => {
    // "ü" takes 2 bytes at 7 and 8
    expect(readSwiftString(nativeString("Welcomeü to MASCon"), 8)).toBe("Welcome...");
  });

  it("reads a bridged string from its NSString", () => {
    const nsString = ObjC.classes.NSString.stringWithUTF8String_(Memory.allocUtf8String("bridged from Objective-C"));
    expect(readSwiftString(swiftString(0n, (1n << 62n) | BigInt(nsString.handle.toString())), 100)).toBe("bridged from Objective-C");
  });

  it("doesn't decode a foreign string", () => {
    expect(readSwiftString(swiftString(0n, 1n << 60n), 100)).toBe("[foreign Swift string not decoded]");
  });
});

describe("SwiftDecoderResolver", () => {
  it("decodes a String, also declared without its module", () => {
    expect(decode("Swift.String", smallString("abc"))).toEqual({ type: "Swift.String", value: "abc" });
    expect(decode("String", smallString("abc")).value).toBe("abc");
  });

  it("decodes the standard library's numbers and Bool, 64-bit integers as decimal strings", () => {
    expect(
      decode(
        "Swift.Int64",
        pointerOf((p) => p.writeS64(int64("9223372036854775807"))),
      ).value,
    ).toBe("9223372036854775807");
    expect(
      decode(
        "Int",
        pointerOf((p) => p.writeS64(-1)),
      ).value,
    ).toBe("-1");
    expect(
      decode(
        "Swift.Int32",
        pointerOf((p) => p.writeS32(-2147483648)),
      ).value,
    ).toBe(-2147483648);
    expect(
      decode(
        "Swift.UInt8",
        pointerOf((p) => p.writeU8(255)),
      ).value,
    ).toBe(255);
    expect(
      decode(
        "Swift.Bool",
        pointerOf((p) => p.writeU8(1)),
      ).value,
    ).toBe(true);
    expect(
      decode(
        "Swift.Double",
        pointerOf((p) => p.writeDouble(3.141592653589793)),
      ).value,
    ).toBe(3.141592653589793);
    expect(
      decode(
        "Swift.Float",
        pointerOf((p) => p.writeFloat(1.5)),
      ).value,
    ).toBe(1.5);
  });

  it("names a type declared without its module by its full name", () => {
    expect(
      decode(
        "Int16",
        pointerOf((p) => p.writeS16(-7)),
      ).type,
    ).toBe("Swift.Int16");
  });

  it("decodes an Objective-C object by its class, and an Optional of one as null for nil", () => {
    const nsString = ObjC.classes.NSString.stringWithUTF8String_(Memory.allocUtf8String("1.5"));
    expect(
      decode(
        "__C.NSString",
        pointerOf((p) => p.writePointer(nsString.handle)),
      ).value,
    ).toEqual({ type: "NSString", value: "1.5" });
    expect(
      decode(
        "Swift.Optional<__C.NSString>",
        pointerOf((p) => p.writePointer(NULL)),
      ).value,
    ).toBeNull();
  });

  it("decodes an enum of the app as the name of its case", () => {
    // MastgTest.Direction: north, south, east, west
    expect(
      decode(
        "MASTestApp.MastgTest.Direction",
        pointerOf((p) => p.writeU8(2)),
      ).value,
    ).toBe("east");
  });

  it("decodes a tuple, an Optional of a number and an Array declared with sugar", () => {
    const tuple = Memory.alloc(16);
    tuple.writeS64(-1);
    tuple.add(8).writeDouble(2.5);
    const none = Memory.alloc(16);
    none.add(8).writeU8(1);

    expect(decode("(Swift.Int, Swift.Double)", tuple).value).toEqual(["-1", 2.5]);
    expect(decode("(code: Int, ratio: Double)", tuple).value).toEqual({ code: "-1", ratio: 2.5 });
    expect([decode("Int?", tuple).value, decode("Int?", none).value]).toEqual(["-1", null]);
    expect(
      decode(
        "[String]",
        pointerOf((p) => p.writePointer(NULL)),
      ).value,
    ).toBeNull();
  });

  it("decodes a @frozen generic struct of the standard library by its fields, its metadata from the Swift runtime", () => {
    const range = Memory.alloc(17);
    range.writeS64(1);
    range.add(8).writeS64(32);
    const none = Memory.alloc(17);
    none.add(16).writeU8(1);

    expect(decode("Swift.Range<Swift.Int>", range).value).toEqual({ lowerBound: "1", upperBound: "32" });
    // an Int uses all its bit patterns: a tag byte follows the Range, 1 for nil
    expect([decode("Swift.Optional<Swift.Range<Swift.Int>>", range).value, decode("Swift.Optional<Swift.Range<Swift.Int>>", none).value]).toEqual([
      { lowerBound: "1", upperBound: "32" },
      null,
    ]);
  });

  it("decodes an enum and a struct of Apple's frameworks that aren't @frozen by their case and fields", () => {
    // Calendar.Component: era, year, month, ...
    expect(
      decode(
        "Foundation.Calendar.Component",
        pointerOf((p) => p.writeU8(2)),
      ).value,
    ).toBe("month");
    expect(
      decode(
        "CryptoKit.SymmetricKeySize",
        pointerOf((p) => p.writeS64(256)),
      ).value,
    ).toEqual({ bitCount: "256" });
  });

  it("outputs the address of a type it doesn't know the layout of", () => {
    const handle = pointerOf((p) => p.writeU8(2));
    expect(decode("MASTestApp.FrookyTypeThatIsNeverLoaded", handle).value).toBe(handle.toString());
  });

  it("decodes with decoder: string, hex, base64, constants, bitmask and throws for an unknown decoder", () => {
    expect(decode("MASTestApp.Token", smallString("tkn-42"), { decoder: "string" }).value).toBe("tkn-42");
    expect(decoderFor("Foundation.Data", { decoder: "string" }).decoderName).toBe("SwiftDataStringDecoder");
    expect(decoderFor("Swift.Optional<Foundation.Data>", { decoder: "string" }).decoderName).toBe("SwiftDataStringDecoder");
    expect(decoderFor("Foundation.Data?", { decoder: "string" }).decoderName).toBe("SwiftDataStringDecoder");

    expect(decode("Swift.String", smallString("frooky"), { decoder: "hex" }).value).toBe("0x66726f6f6b79");
    expect(
      decode(
        "Swift.Int32",
        pointerOf((p) => p.writeS32(-1)),
        { decoder: "hex" },
      ).value,
    ).toBe("0xffffffff");
    expect(decode("Swift.String", smallString("ZnJvb2t5"), { decoder: "base64" }).value).toBe("frooky");
    expect(
      decode(
        "Swift.Int",
        pointerOf((p) => p.writeS64(2)),
        { decoder: "constants", decoderOptions: { constants: { ENCRYPT: 1, DECRYPT: 2 } } },
      ).value,
    ).toBe("DECRYPT");
    expect(
      decode(
        "__C.NSDataWritingOptions",
        pointerOf((p) => p.writeU64(uint64("5"))),
        { decoder: "bitmask", decoderOptions: { constants: { ATOMIC: 1, WITHOUT_OVERWRITING: 2, COMPLETE_PROTECTION: 4 } } },
      ).value,
    ).toEqual(["ATOMIC", "COMPLETE_PROTECTION"]);
    expect(() => decoderFor("Swift.String", { decoder: "getters" as any })).toThrow();
  });
});

export {};
