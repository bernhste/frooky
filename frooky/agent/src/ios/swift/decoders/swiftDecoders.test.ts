import ObjC from "frida-objc-bridge";
import type { SwiftObject } from "frida-swift-bridge";
import Swift from "frida-swift-bridge";
import { MAX_DEPTH_MARKER } from "../../../shared/decoders/recursiveDecoder";
import type { DecoderSettings } from "../../../shared/frookySettings";
import { addressHashCode } from "../../../shared/utils";
import { decodeImportedCMemory, importedCKindOf } from "../swiftBridgeWorkarounds";
import { qualifySwiftType, stripOptionalLayers, supportsCustomDecoderType, truncateUtf8String, utf8EncodeLimited } from "./swiftDecoders";
import { decode, decodeAppValue, decoderFor, optionalMetadata, tupleMetadata, withAppValue } from "./swiftTestValues";

// Each test writes a real Swift value into memory, or gets one from MastgTest of the target app, and decodes
// what a hook gets for it from Swift.Interceptor, with the decoder a hook of the declared type uses.

const decodeImported = (typeName: string, handle: NativePointer, settings: Partial<DecoderSettings> = {}) => {
  const kind = importedCKindOf(stripOptionalLayers(typeName))!;
  return decoderFor(typeName, settings).decode(decodeImportedCMemory(kind, handle)).value;
};

const cgFloatType = () => ["CoreGraphics.CGFloat", "CoreFoundation.CGFloat", "Foundation.CGFloat"].find((name) => Swift.type(name) !== null)!;

describe("swiftDecoders", () => {
  describe("standard library values", () => {
    it("decodes integers, 64-bit ones as decimal strings, a Bool, a Double and a Float", () => {
      expect([
        decode("Swift.Int", int64(-1)),
        decode("Swift.Int64", int64("9223372036854775807")),
        decode("Swift.UInt64", uint64("18446744073709551615")),
        decode("Swift.UInt", uint64("0x8A0A0A0A0A0A0A01")),
        decode("Swift.Int32", -2147483648),
        decode("Swift.Int16", -4),
        decode("Swift.UInt8", 250),
        decode("Swift.Bool", true),
        decode("Swift.Double", 3.141592653589793),
        decode("Swift.Float", 2.5),
      ]).toEqual(["-1", "9223372036854775807", "18446744073709551615", "9946773765235542529", -2147483648, -4, 250, true, 3.141592653589793, 2.5]);
    });

    it("decodes an Int128 as a decimal string and a raw pointer as its address", () => {
      expect([decode("Swift.Int128", -170141183460469231731687303715884105728n), decode("Swift.UnsafeRawPointer", ptr("0x1234"))]).toEqual([
        "-170141183460469231731687303715884105728",
        "0x1234",
      ]);
    });

    it("decodes a String kept in its two words and one on the heap, up to maxLength bytes, and a Character", () => {
      expect([
        decode("Swift.String", "frooky"),
        decode("Swift.String", "Welcome OWASP MASCon"),
        decode("Swift.String", "Welcome OWASP MASCon", { maxLength: 7 }),
        decode("Swift.Character", { _str: "A" }),
        decode("Swift.Character", { _str: "ü" }, { maxLength: 1 }),
      ]).toEqual(["frooky", "Welcome OWASP MASCon", "Welcome...", "A", "..."]);
    });

    it("decodes an Optional as its value and nil as null, also an Optional of an Optional", () => {
      const optionalInt = optionalMetadata("Swift.Int");

      expect([
        decode("Swift.Int?", { some: int64(3) }, {}, optionalInt),
        decode("Swift.Int?", null, {}, optionalInt),
        decode("Swift.String?", { some: "frooky" }, {}, optionalMetadata("Swift.String")),
        decode("Swift.String?", null, {}, optionalMetadata("Swift.String")),
        decode("Swift.Int??", { some: { some: int64(3) } }, {}, optionalMetadata(optionalInt)),
        decode("Swift.Int??", { some: null }, {}, optionalMetadata(optionalInt)),
      ]).toEqual(["3", null, "frooky", null, "3", null]);
    });

    it("decodes a tuple by its element types, as an object only if every element has a label", () => {
      const intDouble = tupleMetadata("Swift.Int", "Swift.Double");

      expect([
        decode("(Swift.Int, Swift.Double)", [int64(-1), 2.5], {}, intDouble),
        decode("(code: Int, ratio: Double)", [int64(-1), 2.5], {}, intDouble),
        decode("(code: Int, Double)", [int64(-1), 2.5], {}, intDouble),
        decode("(name: String, isAdmin: Bool)", ["admin", true], {}, tupleMetadata("Swift.String", "Swift.Bool")),
      ]).toEqual([["-1", 2.5], { code: "-1", ratio: 2.5 }, ["-1", 2.5], { name: "admin", isAdmin: true }]);
    });

    it("decodes an Array element by element, up to maxItems, and an Array in an Array up to maxDepth", () => {
      expect([
        decode("[Int]", [int64(1), int64(2), int64(3)], { maxItems: 2 }, "Swift.Array<Swift.Int>"),
        decode("[String]", ["a", "frooky"], {}, "Swift.Array<Swift.String>"),
        decode("[Character]", [{ _str: "x" }, { _str: "y" }], {}, "Swift.Array<Swift.Character>"),
        decode("[[Int]]", [[int64(1)]], { maxDepth: 1 }, "Swift.Array<Swift.Array<Swift.Int>>"),
      ]).toEqual([["1", "2", "[truncated at 2]"], ["a", "frooky"], ["x", "y"], [MAX_DEPTH_MARKER]]);
    });

    it("keeps no reference to a URL it decoded", () => {
      const retainCount = new NativeFunction(Module.getGlobalExportByName("swift_retainCount"), "size_t", ["pointer"]);
      const decoder = decoderFor("Foundation.URL");

      const counts = withAppValue("url", (value) => {
        const storage = (value as { $handle: NativePointer }).$handle.readPointer();
        const before = Number(retainCount(storage));
        for (let i = 0; i < 10; i++) decoder.decode(value);
        return [before, Number(retainCount(storage))];
      });

      expect(counts[1]).toBe(counts[0]);
    });

    it("shows a C struct by its fields, not as the NSValue it converts to", () => {
      const size = { width: 1.5, height: 2 };

      expect(decode("__C.CGSize", { width: { native: 1.5 }, height: { native: 2 } })).toEqual(size);
    });

    it("decodes a Set and a Dictionary", () => {
      expect([decodeAppValue("Swift.Set<Swift.Int>", "intSet"), decodeAppValue("[String: Int]", "dictionary")]).toEqual([["7"], { port: "8080" }]);
    });
  });

  describe("Foundation and CoreGraphics values", () => {
    it("decodes a Date as ISO 8601 from its seconds since 2001, and a CGFloat as its number", () => {
      expect([
        decode("Foundation.Date", { _time: 1.5 }),
        decode("Foundation.Date", { _time: -978307200 }),
        decode("Foundation.Date?", { some: { _time: 0 } }, {}, optionalMetadata("Foundation.Date")),
        decode(cgFloatType(), { native: 12.5 }),
      ]).toEqual(["2001-01-01T00:00:01.500Z", "1970-01-01T00:00:00.000Z", "2001-01-01T00:00:00.000Z", 12.5]);
    });

    it("decodes Data according to byteFormat, up to maxLength bytes, and a URL as its absolute string", () => {
      expect([
        decodeAppValue("Foundation.Data", "textData"),
        decodeAppValue("Foundation.Data", "textData", { maxLength: 3 }),
        decodeAppValue("Foundation.Data", "binaryData"),
        decodeAppValue("Foundation.Data", "textData", { byteFormat: "hex" }),
        decodeAppValue("Foundation.Data", "binaryData", { byteFormat: "string" }),
        decodeAppValue("Foundation.URL", "url"),
      ]).toEqual(["frooky", "fro...", "0x00ff41", "0x66726f6f6b79", "..A", "https://mas.owasp.org/MASTG/"]);
    });
  });

  describe("values of the app's own types", () => {
    it("decodes a struct as an object of its fields, also a struct in a struct, up to maxDepth", () => {
      const labeled = { mixed: { ratio: 0.5, count: int64(8) }, name: "frooky" };

      expect([
        decode("MASTestApp.MastgMixed", { ratio: 0.5, count: int64(8) }),
        decode("MASTestApp.MastgPair32", { a: -3, b: 7 }),
        decode("MASTestApp.MastgFlags", { on: true, level: -2, ratio: 2.5 }),
        decode("MASTestApp.MastgLabeled", labeled),
        decode("MASTestApp.MastgLabeled", labeled, { maxDepth: 1 }),
      ]).toEqual([
        { ratio: 0.5, count: "8" },
        { a: -3, b: 7 },
        { on: true, level: -2, ratio: 2.5 },
        { mixed: { ratio: 0.5, count: "8" }, name: "frooky" },
        { mixed: MAX_DEPTH_MARKER, name: "frooky" },
      ]);
    });

    it("decodes an enum as the name of its case, with its payload", () => {
      expect([
        decode("MASTestApp.MastgColor", "blue"),
        decode("MASTestApp.MastgTest.Direction", "east"),
        decode("MASTestApp.MastgPayload", { number: int64(5) }),
        decode("MASTestApp.MastgPayload", { ratio: 1.5 }),
        decode("MASTestApp.MastgColor?", { some: "red" }, {}, optionalMetadata("MASTestApp.MastgColor")),
      ]).toEqual(["blue", "east", { number: "5" }, { ratio: 1.5 }, "red"]);
    });

    it("decodes a class instance as its address", () => {
      withAppValue("box", (hookValue) => {
        expect(decoderFor("MASTestApp.MastgBox").decode(hookValue).value).toBe((hookValue as SwiftObject).$handle.toString());
      });
    });

    it("decodes a class instance with decoder: hashCode as its class, with the hash of its address as hashCode", () => {
      withAppValue("box", (hookValue) => {
        expect(decoderFor("MASTestApp.MastgBox", { decoder: "hashCode" }).decode(hookValue)).toEqual({
          type: "MASTestApp.MastgBox",
          value: "MASTestApp.MastgBox",
          hashCode: addressHashCode((hookValue as SwiftObject).$handle),
        });
      });
    });

    it("decodes a struct, an enum and a String with decoder: hashCode as without a decoder", () => {
      const settings = { decoder: "hashCode" as const };

      expect(decoderFor("Swift.String", settings).decode("abc")).toEqual({ type: "Swift.String", value: "abc" });
      expect([decode("MASTestApp.MastgColor", "blue", settings), decode("Swift.Int", int64(-1), settings)]).toEqual(["blue", "-1"]);
    });
  });

  describe("imported C types and Objective-C typed constants, read from memory as their hooks read them", () => {
    it("decodes signed and unsigned imported C integers, 64-bit ones as decimal strings", () => {
      expect([
        decodeImported("__C.CLAuthorizationStatus", Memory.alloc(4).writeS32(-25300)),
        decodeImported("__C.NSDataWritingOptions", Memory.alloc(8).writeU64(uint64("18446744073709551615"))),
        decodeImported("__C.CFComparisonResult", Memory.alloc(8).writeS64(int64("-1"))),
      ]).toEqual([-25300, "18446744073709551615", "-1"]);
    });

    it("decodes float and double typed C constants", () => {
      expect([
        decodeImported("__C.UILayoutPriority", Memory.alloc(4).writeFloat(750.5)),
        decodeImported("__C.UIFontWeight", Memory.alloc(8).writeDouble(0.25)),
      ]).toEqual([750.5, 0.25]);
    });

    it("decodes an Objective-C typed string constant by its NSString value, and null for nil", () => {
      const nsString = ObjC.classes.NSString.stringWithUTF8String_(Memory.allocUtf8String("NSURLNameKey"));

      expect([
        decodeImported("__C.NSURLResourceKey", Memory.alloc(Process.pointerSize).writePointer(nsString.handle)),
        decodeImported("Swift.Optional<__C.NSURLResourceKey>", Memory.alloc(Process.pointerSize).writePointer(NULL)),
      ]).toEqual(["NSURLNameKey", null]);
    });
  });

  describe("decoder: string", () => {
    it("decodes Data as UTF-8 text, a value that isn't text as its decoded value in JSON, up to maxLength bytes, and nil as null", () => {
      expect([
        decodeAppValue("Foundation.Data", "textData", { decoder: "string" }),
        decodeAppValue("A", "textData", { decoder: "string" }),
        decodeAppValue("A", "textData", { decoder: "string", maxLength: 3 }),
        decode("A", { _str: "ü" }, { decoder: "string" }, "Swift.Character"),
        decode("Swift.Int", int64(42), { decoder: "string" }),
        decode("MASTestApp.MastgPair32", { a: -3, b: 7 }, { decoder: "string" }),
        decode("MASTestApp.MastgPair32", { a: -3, b: 7 }, { decoder: "string", maxLength: 5 }),
        decode("Swift.String?", null, { decoder: "string" }, optionalMetadata("Swift.String")),
      ]).toEqual(["frooky", "frooky", "fro...", "ü", "42", '{"a":-3,"b":7}', '{"a":...', null]);
    });
  });

  describe("decoder: hex", () => {
    it("decodes a String, a Character and Data as the hex of their bytes, up to maxLength bytes, also on generic parameters", () => {
      expect([
        decode("Swift.String", "frooky", { decoder: "hex", maxLength: 3 }),
        decode("Swift.Character", { _str: "é" }, { decoder: "hex" }),
        decode("Swift.String?", { some: "A" }, { decoder: "hex" }, optionalMetadata("Swift.String")),
        decodeAppValue("Foundation.Data", "binaryData", { decoder: "hex" }),
        decodeAppValue("Foundation.Data", "textData", { decoder: "hex", maxLength: 3 }),
        decodeAppValue("A", "binaryData", { decoder: "hex" }),
        decode("A", "frooky", { decoder: "hex", maxLength: 3 }, "Swift.String"),
        decode("A", { _str: "é" }, { decoder: "hex" }, "Swift.Character"),
        decodeAppValue("A", "url", { decoder: "hex" }),
      ]).toEqual(["0x66726f...", "0xc3a9", "0x41", "0x00ff41", "0x66726f...", "0x00ff41", "0x66726f...", "0xc3a9", "https://mas.owasp.org/MASTG/"]);
    });

    it("decodes an integer as the bits of its size", () => {
      expect([
        decode("Swift.Int8", -1, { decoder: "hex" }),
        decode("Swift.Int16", -2, { decoder: "hex" }),
        decode("Swift.Int32?", { some: -1 }, { decoder: "hex" }, optionalMetadata("Swift.Int32")),
        decode("Swift.Int", int64(255), { decoder: "hex" }),
        decode("Swift.Int", int64(-1), { decoder: "hex" }),
        decode("Swift.UInt64", uint64("18446744073709551615"), { decoder: "hex" }),
        decode("A", int64(255), { decoder: "hex" }, "Swift.Int"),
        decodeImported("__C.NSDataWritingOptions", Memory.alloc(8).writeU64(5), { decoder: "hex" }),
      ]).toEqual(["0xff", "0xfffe", "0xffffffff", "0xff", "0xffffffffffffffff", "0xffffffffffffffff", "0xff", "0x5"]);
    });

    it("decodes a Float, a Double and a CGFloat as their IEEE 754 bits, and nil as null", () => {
      expect([
        decode("Swift.Float", 1.5, { decoder: "hex" }),
        decode("Swift.Double", 1.5, { decoder: "hex" }),
        decode("A", 1.5, { decoder: "hex" }, "Swift.Double"),
        decode(cgFloatType(), { native: 1.5 }, { decoder: "hex" }),
        decode("Swift.Double?", null, { decoder: "hex" }, optionalMetadata("Swift.Double")),
      ]).toEqual(["0x3fc00000", "0x3ff8000000000000", "0x3ff8000000000000", "0x3ff8000000000000", null]);
    });
  });

  describe("decoder: base64", () => {
    it("decodes a String and Data as text, bytes that aren't text as hex, up to maxLength bytes, and nil as null", () => {
      expect([
        decode("Swift.String", "ZnJvb2t5", { decoder: "base64" }),
        decode("Swift.String?", { some: "ZnJvb2t5" }, { decoder: "base64" }, optionalMetadata("Swift.String")),
        decodeAppValue("Foundation.Data", "base64Data", { decoder: "base64" }),
        decodeAppValue("A", "base64Data", { decoder: "base64" }),
        decode("A", "ZnJvb2t5", { decoder: "base64" }, "Swift.String"),
        decode("Swift.String", "AP8=", { decoder: "base64" }),
        decode("Swift.String", "ZnJvb2t5", { decoder: "base64", maxLength: 3 }),
        decode("Swift.String?", null, { decoder: "base64" }, optionalMetadata("Swift.String")),
      ]).toEqual(["frooky", "frooky", "frooky", "frooky", "frooky", "0x00ff", "fro...", null]);
    });
  });

  describe("decoder: constant and bitmask", () => {
    const constants = { ENCRYPT: 1, DECRYPT: 2, MINUS_ONE: -1 };
    const flags = { ATOMIC: 1, WITHOUT_OVERWRITING: 2, COMPLETE_PROTECTION: 4 };

    it("names a constant of an integer or imported C enum, and keeps a value without a name", () => {
      const settings = { decoder: "constant" as const, decoderOptions: { constants } };

      expect([
        decode("Swift.Int32", 2, settings),
        decode("Swift.Int8", -1, settings),
        decode("Swift.Int", int64(2), settings),
        decode("A", int64(2), settings, "Swift.Int"),
        decodeImported("__C.CLAuthorizationStatus", Memory.alloc(4).writeS32(1), settings),
        decode("Swift.Int32", 3, settings),
        decode("Swift.Int", int64(9), settings),
        decode("Swift.Int?", null, settings, optionalMetadata("Swift.Int")),
      ]).toEqual(["DECRYPT", "MINUS_ONE", "DECRYPT", "DECRYPT", "ENCRYPT", 3, "9", null]);
    });

    it("names the set bits of an integer, and the bits without a name in hex", () => {
      const settings = { decoder: "bitmask" as const, decoderOptions: { constants: flags } };

      expect([
        decode("Swift.UInt32", 6, settings),
        decode("Swift.UInt", uint64(17), settings),
        decode("A", uint64(5), settings, "Swift.UInt"),
        decodeImported("__C.NSDataWritingOptions", Memory.alloc(8).writeU64(5), settings),
        decode("Swift.UInt?", null, settings, optionalMetadata("Swift.UInt")),
      ]).toEqual([
        ["WITHOUT_OVERWRITING", "COMPLETE_PROTECTION"],
        ["ATOMIC", "0x10"],
        ["ATOMIC", "COMPLETE_PROTECTION"],
        ["ATOMIC", "COMPLETE_PROTECTION"],
        null,
      ]);
    });

    it("names the rawValue of an OptionSet written in Swift", () => {
      const type = "Foundation.JSONEncoder.OutputFormatting";
      const constants = { prettyPrinted: 1, sortedKeys: 2 };
      const bitmask = { decoder: "bitmask" as const, decoderOptions: { constants } };
      const constant = { decoder: "constant" as const, decoderOptions: { constants } };

      expect([
        decode(type, { rawValue: uint64(3) }),
        decode(type, { rawValue: uint64(3) }, bitmask),
        decode(type, { rawValue: uint64(10) }, bitmask),
        decode(type, { rawValue: uint64(0) }, bitmask),
        decode(type, { rawValue: uint64(2) }, constant),
        decode(type, { rawValue: uint64(3) }, constant),
        decode("A", { rawValue: uint64(1) }, bitmask, type),
        decode(`${type}?`, { some: { rawValue: uint64(2) } }, bitmask, optionalMetadata(type)),
        decode(`${type}?`, null, bitmask, optionalMetadata(type)),
      ]).toEqual([
        { rawValue: "3" },
        ["prettyPrinted", "sortedKeys"],
        ["sortedKeys", "0x8"],
        [],
        "sortedKeys",
        "3",
        ["prettyPrinted"],
        ["sortedKeys"],
        null,
      ]);
    });

    it("throws without constants", () => {
      expect(() => decoderFor("Swift.Int", { decoder: "constant" })).toThrow("needs its constants");
      expect(() => decoderFor("Swift.Int", { decoder: "bitmask" })).toThrow("needs its constants");
    });
  });

  describe("supportsCustomDecoderType()", () => {
    it("allows hex on text, Data and numbers, base64 on text and Data, constants and bitmask on integers and option sets, and all on generics and Any", () => {
      expect([
        supportsCustomDecoderType("Foundation.Data?", "hex"),
        supportsCustomDecoderType("Swift.Optional<Swift.Double>", "hex"),
        supportsCustomDecoderType("__C.UIFontWeight", "hex"),
        supportsCustomDecoderType("Foundation.Data", "base64"),
        supportsCustomDecoderType("__C.CLAuthorizationStatus", "constant"),
        supportsCustomDecoderType("UInt8?", "bitmask"),
        supportsCustomDecoderType("Foundation.JSONEncoder.OutputFormatting", "bitmask"),
        supportsCustomDecoderType("Foundation.JSONEncoder.OutputFormatting?", "constant"),
        supportsCustomDecoderType("A", "hex"),
        supportsCustomDecoderType("Swift.Optional<A>", "base64"),
        supportsCustomDecoderType("A.Element", "constant"),
        supportsCustomDecoderType("Any", "bitmask"),
      ]).toEqual(Array(12).fill(true));
    });

    it("rejects the other types, and the resolver throws for them", () => {
      expect([
        supportsCustomDecoderType("Swift.Bool", "hex"),
        supportsCustomDecoderType("Swift.Int", "base64"),
        supportsCustomDecoderType("Swift.Double", "constant"),
        supportsCustomDecoderType("Swift.String", "bitmask"),
        supportsCustomDecoderType("Swift.Range<Swift.Int>", "bitmask"),
      ]).toEqual([false, false, false, false, false]);
      expect(() => decoderFor("Swift.Bool", { decoder: "hex" })).toThrow("decoder 'hex' doesn't decode a value of type 'Swift.Bool'");
    });
  });

  describe("type names and UTF-8 limits", () => {
    it("qualifies a type of the standard library declared without its module, and leaves other types as they are", () => {
      expect(["Int", " String ", "Foundation.Data", "[Int]", "Int?", "__C.NSString", "A", "B1", "Self", "Any"].map(qualifySwiftType)).toEqual([
        "Swift.Int",
        "Swift.String",
        "Foundation.Data",
        "[Int]",
        "Int?",
        "__C.NSString",
        "A",
        "B1",
        "Self",
        "Any",
      ]);
    });

    it("strips every layer of Optional, written as ? or Optional<>", () => {
      expect(["Int??", "Swift.Optional<Optional<String>>", "Foundation.Data?", "Int"].map(stripOptionalLayers)).toEqual([
        "Swift.Int",
        "Swift.String",
        "Foundation.Data",
        "Swift.Int",
      ]);
    });

    it("encodes 1- to 4-byte characters and stops before a character that doesn't fit", () => {
      const [all, allTruncated] = utf8EncodeLimited("a€😀", 100);
      const [cut, cutTruncated] = utf8EncodeLimited("a€😀", 7);

      expect([Array.from(all), allTruncated]).toEqual([[0x61, 0xe2, 0x82, 0xac, 0xf0, 0x9f, 0x98, 0x80], false]);
      expect([Array.from(cut), cutTruncated]).toEqual([[0x61, 0xe2, 0x82, 0xac], true]);
    });

    it("truncates a string without splitting a character of 4 bytes", () => {
      expect([truncateUtf8String("a😀b", 4), truncateUtf8String("a😀b", 5), truncateUtf8String("a😀b", 6)]).toEqual(["a...", "a😀...", "a😀b"]);
    });
  });
});
