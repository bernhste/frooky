import ObjC from "frida-objc-bridge";
import { DEFAULT_DECODER_SETTINGS } from "../../../shared/defaultValues";
import { layoutOfTypeName } from "../swiftTypeLayout";
import { decodeSwiftValue } from "./swiftDecoders";

const layout = (typeName: string) => layoutOfTypeName(typeName, () => undefined)!;

describe("swiftDecoders", () => {
  describe("decodeSwiftValue() on imported C types", () => {
    it("decodes signed and unsigned imported C integers, 64-bit ones as decimal strings", () => {
      const i32 = Memory.alloc(4).writeS32(-25300);
      const u64 = Memory.alloc(8).writeU64(uint64("18446744073709551615"));
      const i64 = Memory.alloc(8).writeS64(int64("-1"));

      expect([
        decodeSwiftValue(layout("__C.CLAuthorizationStatus"), i32, DEFAULT_DECODER_SETTINGS),
        decodeSwiftValue(layout("__C.NSDataWritingOptions"), u64, DEFAULT_DECODER_SETTINGS),
        decodeSwiftValue(layout("__C.CFComparisonResult"), i64, DEFAULT_DECODER_SETTINGS),
      ]).toEqual([-25300, "18446744073709551615", "-1"]);
    });

    it("decodes float and double typed C constants", () => {
      const f32 = Memory.alloc(4).writeFloat(750.5);
      const f64 = Memory.alloc(8).writeDouble(0.25);

      expect([
        decodeSwiftValue(layout("__C.UILayoutPriority"), f32, DEFAULT_DECODER_SETTINGS),
        decodeSwiftValue(layout("__C.UIFontWeight"), f64, DEFAULT_DECODER_SETTINGS),
      ]).toEqual([750.5, 0.25]);
    });

    it("decodes an Objective-C typed string constant by its NSString value, and null for nil", () => {
      const nsString = ObjC.classes.NSString.stringWithUTF8String_(Memory.allocUtf8String("NSURLNameKey"));
      const nonNull = Memory.alloc(Process.pointerSize).writePointer(nsString.handle);
      const nilValue = Memory.alloc(Process.pointerSize).writePointer(NULL);

      expect([
        decodeSwiftValue(layout("__C.NSURLResourceKey"), nonNull, DEFAULT_DECODER_SETTINGS),
        decodeSwiftValue(layout("Swift.Optional<__C.NSURLResourceKey>"), nilValue, DEFAULT_DECODER_SETTINGS),
      ]).toEqual(["NSURLNameKey", null]);
    });
  });
});
