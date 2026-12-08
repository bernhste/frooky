import ObjC from "frida-objc-bridge";
import Swift from "frida-swift-bridge";
import { DEFAULT_DECODER_SETTINGS } from "../../../shared/defaultValues";
import { DecoderSettings } from "../../../shared/frookySettings";
import { SwiftDecoderResolver } from "./swiftDecoderResolver";
import { truncateUtf8String } from "./swiftDecoders";

const decoderFor = (type: string, settings: Partial<DecoderSettings> = {}) =>
  SwiftDecoderResolver.resolveDecoder({ type, settings: { ...DEFAULT_DECODER_SETTINGS, ...settings } });

const decode = (type: string, value: unknown, settings: Partial<DecoderSettings> = {}) => decoderFor(type, settings).decode(value);

describe("truncateUtf8String", () => {
  it("keeps strings within maxItems bytes intact", () => {
    expect(truncateUtf8String("abc", 100)).toBe("abc");
    expect(truncateUtf8String("Welcome OWASP", 100)).toBe("Welcome OWASP");
    expect(truncateUtf8String("", 100)).toBe("");
  });

  it("truncates strings exceeding maxItems UTF-8 bytes without splitting multi-byte characters", () => {
    expect(truncateUtf8String("Welcome OWASP MASCon", 7)).toBe("Welcome...");
    // "ü" takes 2 UTF-8 bytes at offsets 7 and 8.
    expect(truncateUtf8String("Welcomeü to MASCon", 8)).toBe("Welcome...");
  });
});

describe("SwiftDecoderResolver", () => {
  it("decodes a String and a Character, also declared without their module", () => {
    expect(decode("Swift.String", "abc")).toEqual({ type: "Swift.String", value: "abc" });
    expect(decode("String", "abc").value).toBe("abc");
    expect(decode("Swift.Character", { _str: "A" })).toEqual({ type: "Swift.Character", value: "A" });
    expect(decode("Character", { _str: "ü" }, { maxItems: 1 }).value).toBe("...");
    expect(decode("Character", { _str: "ü" }, { maxItems: 2 }).value).toBe("ü");
  });

  it("decodes the standard library's numbers and Bool, 64-bit integers as decimal strings", () => {
    expect(decode("Swift.Int64", int64("9223372036854775807")).value).toBe("9223372036854775807");
    expect(decode("Int", int64(-1)).value).toBe("-1");
    expect(decode("Swift.Int32", -2147483648).value).toBe(-2147483648);
    expect(decode("Swift.UInt8", 255).value).toBe(255);
    expect(decode("Swift.Bool", true).value).toBe(true);
    expect(decode("Swift.Double", 3.141592653589793).value).toBe(3.141592653589793);
    expect(decode("Swift.Float", 1.5).value).toBe(1.5);
  });

  it("names a type declared without its module by its full name", () => {
    expect(decode("Int16", -7).type).toBe("Swift.Int16");
  });

  it("decodes an Objective-C object by its class, and an Optional of one as null for nil", () => {
    const nsString = ObjC.classes.NSString.stringWithUTF8String_(Memory.allocUtf8String("1.5"));
    expect(decode("__C.NSString", nsString.handle).value).toEqual({ type: "NSString", value: "1.5" });
    expect(decode("Swift.Optional<__C.NSString>", NULL).value).toBeNull();
  });

  it("decodes an enum case, a tuple, an Optional of a number and an Array declared with sugar", () => {
    expect(decode("MASTestApp.MastgTest.Direction", "east").value).toBe("east");
    expect(decode("(Swift.Int, Swift.Double)", [int64(-1), 2.5]).value).toEqual(["-1", 2.5]);
    expect(decode("(code: Int, ratio: Double)", [int64(-1), 2.5]).value).toEqual({ code: "-1", ratio: 2.5 });
    expect([decode("Int?", { some: int64(-1) }).value, decode("Int?", "none").value]).toEqual(["-1", null]);

    const swiftArray = Swift.struct("Swift.Array<Swift.String>")!.$new(["a", "b", "c"]);
    expect(decode("[String]", swiftArray, { maxItems: 2 }).value).toEqual(["a", "b", "[truncated at 2]"]);

    const charArray = Swift.struct("Swift.Array<Swift.Character>")!.$new([{ _str: "x" }, { _str: "y" }, { _str: "z" }]);
    expect(decode("[Character]", charArray).value).toEqual(["x", "y", "z"]);
    expect([decode("Character?", { some: { _str: "A" } }).value, decode("Character?", "none").value]).toEqual(["A", null]);
  });

  it("decodes structs and Optionals of structs", () => {
    const range = { lowerBound: int64(1), upperBound: int64(32) };
    expect(decode("Swift.Range<Swift.Int>", range).value).toEqual({ lowerBound: "1", upperBound: "32" });
    expect([
      decode("Swift.Optional<Swift.Range<Swift.Int>>", { some: range }).value,
      decode("Swift.Optional<Swift.Range<Swift.Int>>", "none").value,
    ]).toEqual([{ lowerBound: "1", upperBound: "32" }, null]);
  });

  it("decodes with decoder: string, hex, base64, constants, bitmask and throws for an unknown decoder", () => {
    expect(decode("MASTestApp.Token", "tkn-42", { decoder: "string" }).value).toBe("tkn-42");
    expect(decoderFor("Foundation.Data", { decoder: "string" }).decoderName).toBe("SwiftDataStringDecoder");
    expect(decoderFor("Swift.Optional<Foundation.Data>", { decoder: "string" }).decoderName).toBe("SwiftDataStringDecoder");
    expect(decoderFor("Foundation.Data?", { decoder: "string" }).decoderName).toBe("SwiftDataStringDecoder");

    expect(decode("Swift.String", "frooky", { decoder: "hex" }).value).toBe("0x66726f6f6b79");
    expect(decode("Swift.Character", { _str: "A" }, { decoder: "hex" }).value).toBe("0x41");
    expect(decode("Swift.Int32", -1, { decoder: "hex" }).value).toBe("0xffffffff");
    expect(decode("Swift.String", "ZnJvb2t5", { decoder: "base64" }).value).toBe("frooky");
    expect(decode("Swift.Character", { _str: "QQ==" }, { decoder: "base64" }).value).toBe("A");
    expect(decode("Swift.Int", int64(2), { decoder: "constants", decoderOptions: { constants: { ENCRYPT: 1, DECRYPT: 2 } } }).value).toBe("DECRYPT");
    expect(
      decode("__C.NSDataWritingOptions", uint64("5"), {
        decoder: "bitmask",
        decoderOptions: { constants: { ATOMIC: 1, WITHOUT_OVERWRITING: 2, COMPLETE_PROTECTION: 4 } },
      }).value,
    ).toEqual(["ATOMIC", "COMPLETE_PROTECTION"]);
    expect(() => decoderFor("Swift.String", { decoder: "getters" as any })).toThrow();
  });
});

export {};
