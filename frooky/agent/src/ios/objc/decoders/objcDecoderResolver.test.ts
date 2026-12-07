import ObjC from "frida-objc-bridge";
import { DEFAULT_DECODER_SETTINGS } from "../../../shared/defaultValues";
import { MAX_DEPTH_MARKER } from "../../../shared/decoders/recursiveDecoder";
import { DecoderSettings } from "../../../shared/frookySettings";
import { ObjcDecoderResolver } from "./objcDecoderResolver";

const decoderFor = (type: string, settings: Partial<DecoderSettings> = {}) =>
  ObjcDecoderResolver.resolveDecoder({ type, settings: { ...DEFAULT_DECODER_SETTINGS, ...settings } });

const decode = (type: string, value: ObjC.Object | NativePointer, settings: Partial<DecoderSettings> = {}) =>
  decoderFor(type, settings).decode(value instanceof NativePointer ? value : value.handle).value;

const nsString = (text: string): ObjC.Object => ObjC.classes.NSString.stringWithUTF8String_(Memory.allocUtf8String(text));

const nsData = (bytes: number[]): ObjC.Object => {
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
  describe("objects", () => {
    it("decodes an NSString as its text", () => {
      expect(decode("NSString *", nsString("Welcome OWASP MASCon"))).toBe("Welcome OWASP MASCon");
    });

    it("keeps the runtime class of a value declared as id", () => {
      expect(decode("id", nsString("abc"))).toEqual({ type: "NSString", value: "abc" });
      expect(decode("id", nsNumber(42))).toEqual({ type: "NSNumber", value: 42 });
    });

    it("cuts an NSString at maxItems", () => {
      expect(decode("NSString *", nsString("frooky"), { maxItems: 3 })).toBe("fro...");
    });

    it("decodes an NSData as hex", () => {
      expect(decode("NSData *", nsData([0x66, 0x72, 0x00, 0xff]))).toBe("0x667200ff");
      expect(decode("NSData *", nsData([0x01, 0x02, 0x03]), { maxItems: 2 })).toBe("0x0102...");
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

    it("throws for a decoder that doesn't decode the type", () => {
      expect(() => decoderFor("SEL", { decoder: "hex" })).toThrow();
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
    });

    it("doesn't decode a struct passed by value", () => {
      expect(decode("struct CGRect", ptr(0))).toBe("[struct CGRect not decoded]");
    });
  });
});

export {};
