import ObjC from "frida-objc-bridge";
import { DEFAULT_DECODER_SETTINGS } from "../../../shared/defaultValues";
import { MAX_DEPTH_MARKER } from "../../../shared/decoders/recursiveDecoder";
import type { DecoderSettings } from "../../../shared/frookySettings";
import { addressHashCode } from "../../../shared/utils";
import { ObjcDecoderResolver } from "./objcDecoderResolver";

const decoderFor = (type: string, settings: Partial<DecoderSettings> = {}) =>
  ObjcDecoderResolver.resolveDecoder({ type, settings: { ...DEFAULT_DECODER_SETTINGS, ...settings } });

const decode = (type: string, value: ObjC.Object | NativePointer, settings: Partial<DecoderSettings> = {}) =>
  decoderFor(type, settings).decode(value instanceof NativePointer ? value : value.handle).value;

const nsString = (text: string): ObjC.Object => ObjC.classes.NSString.stringWithUTF8String_(Memory.allocUtf8String(text));

const nsData = (bytes: number[]): ObjC.Object => {
  if (bytes.length === 0) return ObjC.classes.NSData.data();
  const buffer = Memory.alloc(bytes.length);
  buffer.writeByteArray(bytes);
  return ObjC.classes.NSData.dataWithBytes_length_(buffer, bytes.length);
};

const nsArray = (...items: ObjC.Object[]): ObjC.Object => {
  const array = ObjC.classes.NSMutableArray.array();
  for (const item of items) array.addObject_(item);
  return array;
};

const nsNumber = (value: number): ObjC.Object => ObjC.classes.NSNumber.numberWithInt_(value);

describe("ObjcDecoderResolver", () => {
  it("lets C pointers be sliced, but no objects", () => {
    expect(decoderFor("const void *").sliceRoles).toEqual(["length", "offset"]);
    expect(decoderFor("int").sliceRoles).toEqual([]);
    expect(decoderFor("NSData *").sliceRoles).toEqual([]);
  });

  describe("objects", () => {
    it("decodes an NSString as its text", () => {
      expect(decode("NSString *", nsString("Welcome OWASP MASCon"))).toBe("Welcome OWASP MASCon");
    });

    it("keeps the runtime class of a value declared as id", () => {
      expect(decode("id", nsString("abc"))).toEqual({ type: "NSString", value: "abc" });
      expect(decode("id", nsNumber(42))).toEqual({ type: "NSNumber", value: 42 });
    });

    it("cuts an NSString at maxLength", () => {
      expect(decode("NSString *", nsString("frooky"), { maxLength: 3 })).toBe("fro...");
      expect(decode("NSString *", nsString("a🙂b"), { maxLength: 2 })).toBe("a...");
    });

    it("decodes NSStrings of every class and encoding", () => {
      const long = "Grüße 🙂 ".repeat(40);
      const strings = [nsString(""), nsString("tagged"), nsString(long), ObjC.classes.NSMutableString.stringWithString_(nsString(long))];
      const texts = ["", "tagged", long, long];
      // The second time, the classes of the strings are cached.
      for (let i = 0; i < 2; i++) {
        expect(strings.map((string) => decode("NSString *", string, { maxLength: 1000 }))).toEqual(texts);
        expect(decode("NSArray *", nsArray(...strings), { maxLength: 1000 })).toEqual(texts.map((value) => ({ type: "NSString", value })));
      }
    });

    it("decodes an NSData according to byteFormat, also inside an NSDictionary", () => {
      const text = nsData([0x66, 0x72, 0x6f, 0x6f, 0x6b, 0x79]);
      const binary = nsData([0x66, 0x72, 0x00, 0xff]);
      const empty = nsData([]);
      const dictionary = ObjC.classes.NSMutableDictionary.dictionary();
      dictionary.setObject_forKey_(text, nsString("token"));

      expect(decode("NSData *", text)).toBe("frooky");
      expect(decode("NSData *", binary)).toBe("0x667200ff");
      expect(decode("NSData *", empty)).toBe("");
      expect(decode("NSData *", text, { byteFormat: "hex" })).toBe("0x66726f6f6b79");
      expect(decode("NSData *", empty, { byteFormat: "hex" })).toBe("0x");
      expect(decode("NSData *", binary, { byteFormat: "string" })).toBe("fr..");
      expect(decode("NSData *", nsData([0x01, 0x02, 0x03]), { maxLength: 2 })).toBe("0x0102...");
      expect(decode("NSDictionary *", dictionary)).toEqual({ token: { type: "NSData", value: "frooky" } });
      expect(decode("NSDictionary *", dictionary, { byteFormat: "hex" })).toEqual({ token: { type: "NSData", value: "0x66726f6f6b79" } });
    });

    it("decodes an NSNumber as a boolean, a number or, beyond 2^53, a decimal string", () => {
      expect(decode("NSNumber *", ObjC.classes.NSNumber.numberWithBool_(true))).toBe(true);
      expect(decode("NSNumber *", ObjC.classes.NSNumber.numberWithDouble_(1.5))).toBe(1.5);
      expect(decode("NSNumber *", ObjC.classes.NSNumber.numberWithLongLong_(int64("9007199254740993")))).toBe("9007199254740993");
    });

    it("decodes an NSArray element by element", () => {
      expect(decode("NSArray *", nsArray(nsString("alpha"), nsNumber(1)))).toEqual([
        { type: "NSString", value: "alpha" },
        { type: "NSNumber", value: 1 },
      ]);
    });

    it("decodes at most maxItems elements", () => {
      expect(decode("NSArray *", nsArray(nsString("a"), nsString("b"), nsString("c")), { maxItems: 2 })).toEqual([
        { type: "NSString", value: "a" },
        { type: "NSString", value: "b" },
        "[truncated at 2]",
      ]);
    });

    it("stops at maxDepth", () => {
      expect(decode("NSArray *", nsArray(nsArray(nsString("deep"))), { maxDepth: 1 })).toEqual([{ type: "NSArray", value: MAX_DEPTH_MARKER }]);
    });

    it("decodes an NSDictionary with its keys as strings", () => {
      const dictionary = ObjC.classes.NSMutableDictionary.dictionary();
      dictionary.setObject_forKey_(nsString("admin"), nsString("user"));
      dictionary.setObject_forKey_(nsNumber(3), nsString("max"));
      expect(decode("NSDictionary *", dictionary)).toEqual({
        user: { type: "NSString", value: "admin" },
        max: { type: "NSNumber", value: 3 },
      });
    });

    it("decodes an NSURL as its absolute string and NSNull as null", () => {
      const url = ObjC.classes.NSURL.URLWithString_(nsString("https://mas.owasp.org/MASTG/"));
      expect(decode("NSURL *", url)).toBe("https://mas.owasp.org/MASTG/");
      expect(decode("id", ObjC.classes.NSNull.null())).toEqual({ type: "NSNull", value: null });
    });

    it("decodes another object as its description", () => {
      const object = ObjC.classes.NSObject.new();
      expect(decode("NSObject *", object)).toBe(String(object));
      object.release();
    });

    it("decodes nil as null", () => {
      expect(decode("NSString *", NULL)).toBeNull();
      expect(decode("id", NULL)).toBeNull();
    });

    it("decodes an NSNumber by its objCType: a char, a short, a float, an unsigned 64-bit integer, NaN and infinity", () => {
      const NSNumber = ObjC.classes.NSNumber;
      expect(decode("NSNumber *", NSNumber.numberWithBool_(false))).toBe(false);
      expect(decode("NSNumber *", NSNumber.numberWithChar_(-5))).toBe(-5);
      expect(decode("NSNumber *", NSNumber.numberWithShort_(-300))).toBe(-300);
      expect(decode("NSNumber *", NSNumber.numberWithFloat_(2.5))).toBe(2.5);
      expect(decode("NSNumber *", NSNumber.numberWithUnsignedLongLong_(uint64("18446744073709551615")))).toBe("18446744073709551615");
      expect(decode("NSNumber *", NSNumber.numberWithDouble_(NaN))).toBe("nan");
      expect(decode("NSNumber *", NSNumber.numberWithDouble_(Infinity))).toBe("inf");
    });

    it("decodes an NSDecimalNumber as its decimal string, with the digits a double can't hold", () => {
      const decimal = ObjC.classes.NSDecimalNumber.decimalNumberWithString_(nsString("3.141592653589793238462643383"));

      expect(decode("NSDecimalNumber *", decimal)).toBe("3.141592653589793238462643383");
      expect(decode("id", decimal)).toEqual({ type: "NSDecimalNumber", value: "3.141592653589793238462643383" });
      expect(decode("NSNumber *", ObjC.classes.NSDecimalNumber.notANumber())).toBe("NaN");
    });

    it("decodes an NSSet and an NSOrderedSet element by element, at most maxItems", () => {
      const set = ObjC.classes.NSSet.setWithArray_(nsArray(nsNumber(1), nsNumber(2), nsNumber(3)));
      const ordered = ObjC.classes.NSOrderedSet.orderedSetWithArray_(nsArray(nsString("a"), nsString("b")));

      const elements = decode("NSSet *", set) as { type: string; value: number }[];
      expect(elements.map((element) => element.value).sort((a, b) => a - b)).toEqual([1, 2, 3]);
      expect(decode("NSSet *", set, { maxItems: 2 })).toHaveLength(3);
      expect((decode("NSSet *", set, { maxItems: 2 }) as unknown[])[2]).toBe("[truncated at 2]");
      expect(decode("NSSet *", set, { maxDepth: 0 })).toBe(MAX_DEPTH_MARKER);
      expect(decode("id", ordered)).toEqual({
        type: "NSOrderedSet",
        value: [
          { type: "NSString", value: "a" },
          { type: "NSString", value: "b" },
        ],
      });
    });

    it("decodes at most maxItems entries of an NSDictionary", () => {
      const dictionary = ObjC.classes.NSMutableDictionary.dictionary();
      dictionary.setObject_forKey_(nsNumber(1), nsString("one"));
      dictionary.setObject_forKey_(nsNumber(2), nsString("two"));

      const entries = decode("NSDictionary *", dictionary, { maxItems: 1 }) as Record<string, unknown>;

      expect(Object.keys(entries)).toHaveLength(2);
      expect(entries["..."]).toBe("[truncated at 1]");
    });

    it("names an object of a private subclass by its public class, and cuts its description at maxLength", () => {
      const date = ObjC.classes.NSDate.dateWithTimeIntervalSince1970_(0);

      expect(decode("id", date)).toEqual({ type: "NSDate", value: String(date) });
      expect(decode("NSDate *", date, { maxLength: 4 })).toBe(`${String(date).slice(0, 4)}...`);
    });

    it("decodes a class passed as id as its name", () => {
      const string = nsString("abc");
      expect(decode("id", string)).toEqual({ type: "NSString", value: "abc" });
      for (const cls of [ObjC.classes.NSString, string.$class]) expect(decode("id", cls)).toEqual({ type: "Class", value: cls.$className });
    });
  });

  describe("pointers to objects", () => {
    it("decodes the object an out parameter points to, and an empty one as null", () => {
      const out = Memory.alloc(Process.pointerSize);
      expect(decode("NSString **", out)).toBeNull();
      out.writePointer(nsString("written").handle);
      expect(decode("NSString **", out)).toEqual({ type: "NSString", value: "written" });
    });
  });

  describe("decoder:", () => {
    it("hex decodes the UTF-8 bytes of an NSString", () => {
      expect(decode("NSString *", nsString("frooky"), { decoder: "hex" })).toBe("0x66726f6f6b79");
    });

    it("base64 decodes an NSString", () => {
      expect(decode("NSString *", nsString("ZnJvb2t5"), { decoder: "base64" })).toBe("frooky");
    });

    it("string decodes an NSData as UTF-8 text and any other object as its description", () => {
      const bytes = Memory.allocUtf8String("frooky");
      const data = ObjC.classes.NSData.dataWithBytes_length_(bytes, 6);
      expect(decode("NSData *", data, { decoder: "string" })).toBe("frooky");
      expect(decode("NSNumber *", nsNumber(42), { decoder: "string" })).toBe("42");
    });

    it("hex decodes at most maxLength bytes, and another object by the UTF-8 of its description", () => {
      expect(decode("NSString *", nsString("frooky"), { decoder: "hex", maxLength: 3 })).toBe("0x66726f...");
      expect(decode("NSData *", nsData([0x01, 0x02, 0x03]), { decoder: "hex", maxLength: 2 })).toBe("0x0102...");
      expect(decode("NSNumber *", nsNumber(42), { decoder: "hex" })).toBe("0x3432");
      expect(decode("NSString *", NULL, { decoder: "hex" })).toBeNull();
    });

    it("base64 decodes the text in an NSData, binary bytes as hex", () => {
      const text = (value: string) => nsData(Array.from(value, (c) => c.charCodeAt(0)));
      expect(decode("NSData *", text("ZnJvb2t5"), { decoder: "base64" })).toBe("frooky");
      expect(decode("NSString *", nsString("AP8="), { decoder: "base64" })).toBe("0x00ff");
      expect(decode("NSString *", NULL, { decoder: "base64" })).toBeNull();
    });

    it("string decodes at most maxLength bytes of an NSData, without a cut UTF-8 character", () => {
      expect(decode("NSData *", nsData([0x66, 0x72, 0x6f, 0x6f]), { decoder: "string", maxLength: 3 })).toBe("fro...");
      expect(decode("NSData *", nsData([0x61, 0xc3, 0xa9]), { decoder: "string", maxLength: 2 })).toBe("a...");
      expect(decode("NSData *", NULL, { decoder: "string" })).toBeNull();
    });

    it("hashCode decodes an object as its class, with the hash of its address as hashCode", () => {
      const dictionary = ObjC.classes.NSMutableDictionary.dictionary();
      const request = ObjC.classes.NSMutableURLRequest.alloc().init();
      const decoded = (type: string, object: ObjC.Object) => decoderFor(type, { decoder: "hashCode" }).decode(object.handle);

      expect(decoded("NSDictionary *", dictionary)).toEqual({
        type: "NSDictionary *",
        value: "NSDictionary",
        hashCode: addressHashCode(dictionary.handle),
      });
      expect(decoded("id", request)).toEqual({ type: "id", value: "NSMutableURLRequest", hashCode: addressHashCode(request.handle) });
      expect(decoded("id", ObjC.classes.NSString)).toEqual({
        type: "id",
        value: "NSString",
        hashCode: addressHashCode(ObjC.classes.NSString.handle),
      });
    });

    it("hashCode decodes a value that is held in the pointer itself as without a decoder, and nil as null", () => {
      const decoded = (type: string, value: NativePointer) => decoderFor(type, { decoder: "hashCode" }).decode(value);

      expect(decoded("NSString *", nsString("tagged").handle)).toEqual({ type: "NSString *", value: "tagged" });
      expect(decoded("id", nsNumber(42).handle)).toEqual({ type: "id", value: { type: "NSNumber", value: 42 } });
      expect(decoded("id", NULL)).toEqual({ type: "id", value: null });
    });

    it("throws for a decoder that doesn't decode the type", () => {
      expect(() => decoderFor("SEL", { decoder: "hex" })).toThrow();
      expect(() => decoderFor("SEL", { decoder: "hashCode" })).toThrow("decoder 'hashCode' doesn't decode a value of type 'SEL'");
      expect(() => decoderFor("int", { decoder: "hashCode" })).toThrow("decoder 'hashCode' doesn't decode a value of type 'int'");
    });
  });

  describe("other types", () => {
    it("decodes C types with the native decoders", () => {
      expect(decode("BOOL", ptr(1))).toBe(true);
      expect(decode("NSInteger", ptr(2147483647))).toBe("2147483647");
    });

    it("outputs a C value under its Foundation name, not its C type", () => {
      const bool = decoderFor("BOOL").decode(ptr(1));
      expect([bool.type, bool.value]).toEqual(["BOOL", true]);
      const integer = decoderFor("NSInteger").decode(ptr(7));
      expect([integer.type, integer.value]).toEqual(["NSInteger", "7"]);
    });

    it("decodes a selector and a class as their names", () => {
      expect(decode("SEL", ObjC.selector("setObject:forKey:"))).toBe("setObject:forKey:");
      expect(decode("Class", ObjC.classes.NSString)).toBe("NSString");
      expect([decode("SEL", NULL), decode("Class", NULL)]).toEqual([null, null]);
    });

    it("doesn't decode a struct passed by value", () => {
      expect(decode("struct CGRect", ptr(0))).toBe("[struct CGRect not decoded]");
    });
  });
});
