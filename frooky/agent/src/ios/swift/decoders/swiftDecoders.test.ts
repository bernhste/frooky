import ObjC from "frida-objc-bridge";
import { DEFAULT_DECODER_SETTINGS } from "../../../shared/defaultValues";
import { decodeImportedCMemory, importedCKindOf } from "../swiftBridgeWorkarounds";
import { decodeSwiftValue } from "./swiftDecoders";

const decodeImported = (typeName: string, handle: NativePointer) => {
  const kind = importedCKindOf(typeName.replace(/^Swift\.Optional<(.+)>$/, "$1"))!;
  return decodeSwiftValue(decodeImportedCMemory(kind, handle), typeName, DEFAULT_DECODER_SETTINGS);
};

describe("swiftDecoders", () => {
  describe("decodeSwiftValue() on imported C types and special Foundation/CoreGraphics values", () => {
    it("decodes signed and unsigned imported C integers, 64-bit ones as decimal strings", () => {
      const i32 = Memory.alloc(4).writeS32(-25300);
      const u64 = Memory.alloc(8).writeU64(uint64("18446744073709551615"));
      const i64 = Memory.alloc(8).writeS64(int64("-1"));

      expect([
        decodeImported("__C.CLAuthorizationStatus", i32),
        decodeImported("__C.NSDataWritingOptions", u64),
        decodeImported("__C.CFComparisonResult", i64),
      ]).toEqual([-25300, "18446744073709551615", "-1"]);
    });

    it("decodes float and double typed C constants and CGFloat structs", () => {
      const f32 = Memory.alloc(4).writeFloat(750.5);
      const f64 = Memory.alloc(8).writeDouble(0.25);

      expect([
        decodeImported("__C.UILayoutPriority", f32),
        decodeImported("__C.UIFontWeight", f64),
        decodeSwiftValue({ native: 12.5 }, "CoreGraphics.CGFloat", DEFAULT_DECODER_SETTINGS),
      ]).toEqual([750.5, 0.25, 12.5]);
    });

    it("decodes an Objective-C typed string constant by its NSString value, and null for nil", () => {
      const nsString = ObjC.classes.NSString.stringWithUTF8String_(Memory.allocUtf8String("NSURLNameKey"));
      const nonNull = Memory.alloc(Process.pointerSize).writePointer(nsString.handle);
      const nilValue = Memory.alloc(Process.pointerSize).writePointer(NULL);

      expect([decodeImported("__C.NSURLResourceKey", nonNull), decodeImported("Swift.Optional<__C.NSURLResourceKey>", nilValue)]).toEqual([
        "NSURLNameKey",
        null,
      ]);
    });
  });
});
