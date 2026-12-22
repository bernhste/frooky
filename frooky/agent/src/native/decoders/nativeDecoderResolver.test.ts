import { DEFAULT_DECODER_SETTINGS } from "../../shared/defaultValues";
import type { DecoderArgRole } from "../../shared/decoders/decoderArgs";
import type { DecoderName } from "../../shared/frookySettings";
import { NativeDecoderResolver } from "./nativeDecoderResolver";
import { NativeFallbackDecoder } from "./nativeFallbackDecoder";
import { NativeReferenceDecoder } from "./nativeReferenceDecoder";
import { NativeStringDecoder } from "./nativeStringDecoder";
import { NativeValueDecoder } from "./nativeValueDecoder";

describe("NativeDecoderResolver", () => {
  describe("resolveDecoder()", () => {
    it("should resolve a fundamental type to a NativeValueDecoder", () => {
      const decoder = NativeDecoderResolver.resolveDecoder({ type: "int", settings: DEFAULT_DECODER_SETTINGS });
      expect(decoder).toBeInstanceOf(NativeValueDecoder);
      expect(decoder.decode(ptr(42))).toEqual({ type: "int", value: 42 });
    });

    it("should decode a fundamental type alias using its canonical decoder, while echoing back the declared type string", () => {
      const decoder = NativeDecoderResolver.resolveDecoder({ type: "unsigned int", settings: DEFAULT_DECODER_SETTINGS });
      expect(decoder).toBeInstanceOf(NativeValueDecoder);
      // "unsigned int" is decoded as "uint", but the declared type is returned
      expect(decoder.decode(ptr(0xffff))).toEqual({ type: "unsigned int", value: 65535 });
    });

    it("should preserve the declared name alongside the decoded value", () => {
      const decoder = NativeDecoderResolver.resolveDecoder({ type: "int", name: "count", settings: DEFAULT_DECODER_SETTINGS });
      expect(decoder.decode(ptr(7))).toEqual({ type: "int", name: "count", value: 7 });
    });

    it("lets only pointers be sliced", () => {
      const rolesOf = (type: string, decoder?: DecoderName) =>
        NativeDecoderResolver.resolveDecoder({ type, settings: { ...DEFAULT_DECODER_SETTINGS, decoder } }).sliceRoles;
      const both: DecoderArgRole[] = ["length", "offset"];
      const cases: [string, DecoderName | undefined, DecoderArgRole[]][] = [
        ["void *", undefined, both],
        ["char *", undefined, both],
        ["int *", undefined, both],
        ["char16_t *", undefined, both],
        ["void *", "string", both],
        ["void *", "base64", both],
        ["void *", "hex", both],
        ["void *", "utf16", both],
        ["char **", "nullTerminatedArray", ["offset"]],
        ["struct sockaddr *", "sockaddr", ["length"]],
        ["int", undefined, []],
        ["int", "hex", []],
        ["int", "fd", []],
      ];

      for (const [type, decoder, roles] of cases) expect([type, decoder, rolesOf(type, decoder)]).toEqual([type, decoder, roles]);
    });

    it("should resolve a pointer type to a NativeReferenceDecoder", () => {
      const scratch = Memory.alloc(16);
      scratch.writeUtf8String("hello");
      const decoder = NativeDecoderResolver.resolveDecoder({ type: "char*", settings: DEFAULT_DECODER_SETTINGS });
      expect(decoder).toBeInstanceOf(NativeReferenceDecoder);
      expect(decoder.decode(scratch)).toEqual({ type: "char*", value: "hello" });
    });

    it("should resolve a pointer type spelled with a normalized alias base type", () => {
      const scratch = Memory.alloc(1);
      scratch.writeU8(1);
      const decoder = NativeDecoderResolver.resolveDecoder({ type: "_Bool *", settings: DEFAULT_DECODER_SETTINGS });
      expect(decoder).toBeInstanceOf(NativeReferenceDecoder);
      expect(decoder.decode(scratch)).toEqual({ type: "_Bool *", value: true });
    });

    it("should fall back to NativeFallbackDecoder for an unrecognized fundamental type", () => {
      const decoder = NativeDecoderResolver.resolveDecoder({ type: "SomeStruct", settings: DEFAULT_DECODER_SETTINGS });
      expect(decoder).toBeInstanceOf(NativeFallbackDecoder);
      expect(decoder.decode(ptr(0x12345678))).toEqual({ type: "SomeStruct", value: "0x12345678" });
    });

    it("should fall back to NativeFallbackDecoder for a pointer to an unrecognized base type", () => {
      const decoder = NativeDecoderResolver.resolveDecoder({ type: "MyStruct*", settings: DEFAULT_DECODER_SETTINGS });
      expect(decoder).toBeInstanceOf(NativeFallbackDecoder);
      expect(decoder.decode(ptr(0x12345678))).toEqual({ type: "MyStruct*", value: "0x12345678" });
    });

    it("should resolve `decoder: string` to a NativeStringDecoder regardless of the declared type", () => {
      const decoder = NativeDecoderResolver.resolveDecoder({ type: "void *", settings: { ...DEFAULT_DECODER_SETTINGS, decoder: "string" } });
      expect(decoder).toBeInstanceOf(NativeStringDecoder);
      expect(decoder.decode(Memory.allocUtf8String("hello"))).toEqual({ type: "void *", value: "hello" });
    });

    it("should throw a descriptive error for an unknown custom decoder", () => {
      expect(() =>
        NativeDecoderResolver.resolveDecoder({ type: "void *", settings: { ...DEFAULT_DECODER_SETTINGS, decoder: "nope" as DecoderName } }),
      ).toThrow('Unknown custom decoder: "nope"');
    });
  });
});
