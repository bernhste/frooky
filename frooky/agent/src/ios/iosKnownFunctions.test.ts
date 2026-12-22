import ObjC from "frida-objc-bridge";
import { knownDeclaration } from "../native/knownFunctions";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_DECODER_SETTINGS } from "../shared/defaultValues";
import { addressHashCode } from "../shared/utils";
import { KNOWN_FUNCTIONS } from "./iosKnownFunctions";
import { IosNativeDecoderResolver, isIosPointerType } from "./iosNativeDecoderResolver";

const decode = (type: string, value: NativePointer) =>
  IosNativeDecoderResolver.resolveDecoder({ type, settings: DEFAULT_DECODER_SETTINGS }).decode(value);

const nsString = (text: string): ObjC.Object => ObjC.classes.NSString.stringWithUTF8String_(Memory.allocUtf8String(text));

const pointerTo = (value: NativePointer): NativePointer => {
  const pointer = Memory.alloc(Process.pointerSize);
  pointer.writePointer(value);
  return pointer;
};

describe("KNOWN_FUNCTIONS of iOS", () => {
  it("declares values that all have a decoder", () => {
    for (const { modules, functions } of KNOWN_FUNCTIONS) {
      for (const symbol of Object.keys(functions)) {
        const moduleName = modules?.[0].replace("*", "kernel") ?? "App";
        const { params, returns } = knownDeclaration(KNOWN_FUNCTIONS, moduleName, symbol, DEFAULT_BASE_DECODER_SETTINGS)!;
        for (const decodable of returns ? [...params!, returns] : params!) {
          expect(() => IosNativeDecoderResolver.resolveDecoder(decodable)).not.toThrow();
        }
      }
    }
  });

  it("names functions that the system exports", () => {
    const missing = KNOWN_FUNCTIONS.filter(({ modules }) => modules !== undefined)
      .flatMap(({ functions }) => Object.keys(functions))
      .filter((symbol) => Module.findGlobalExportByName(symbol) === null);
    expect(missing).toEqual([]);
  });
});

describe("isIosPointerType()", () => {
  it("knows the pointers whose names have no `*`", () => {
    const types = ["CFStringRef", "const CFDataRef", "SecKeyRef", "id", "SEL", "GLfloat", "CGFloat", "CGRect"];
    expect(types.filter(isIosPointerType)).toEqual(["CFStringRef", "const CFDataRef", "SecKeyRef", "id", "SEL"]);
  });
});

describe("IosNativeDecoderResolver", () => {
  it("decodes a Core Foundation value as the object it is", () => {
    expect(decode("CFStringRef", nsString("frooky").handle)).toEqual({ type: "CFStringRef", value: "frooky" });
    const dictionary = ObjC.classes.NSMutableDictionary.dictionary();
    dictionary.setObject_forKey_(nsString("value"), nsString("key"));
    expect(decode("CFDictionaryRef", dictionary.handle)).toEqual({
      type: "CFDictionaryRef",
      value: { key: { type: "NSString", value: "value" } },
    });
  });

  it("decodes NULL", () => {
    expect(decode("CFDictionaryRef", NULL).value).toBe(null);
    expect(decode("CFTypeRef *", NULL).value).toBe(null);
    expect(decode("CFTypeRef *", pointerTo(NULL)).value).toBe(null);
  });

  it("shows the address of what isn't an object behind an out pointer", () => {
    const noObject = Memory.alloc(64);
    expect(decode("CFTypeRef *", pointerTo(noObject)).value).toBe(noObject.toString());
  });

  it("decodes any other type like a native hook", () => {
    expect(decode("int", ptr(7)).value).toBe(7);
  });

  describe("decoder: hashCode", () => {
    const identify = (type: string, value: NativePointer) =>
      IosNativeDecoderResolver.resolveDecoder({ type, settings: { ...DEFAULT_DECODER_SETTINGS, decoder: "hashCode" } }).decode(value);

    it("decodes a Core Foundation value and an id as the class of the object, with the hash of its address as hashCode", () => {
      const dictionary = ObjC.classes.NSMutableDictionary.dictionary();
      const hashCode = addressHashCode(dictionary.handle);

      expect(identify("CFDictionaryRef", dictionary.handle)).toEqual({ type: "CFDictionaryRef", value: "NSDictionary", hashCode });
      expect(identify("CFTypeRef", dictionary.handle)).toEqual({ type: "CFTypeRef", value: "NSDictionary", hashCode });
      expect(identify("id", dictionary.handle)).toEqual({ type: "id", value: "NSDictionary", hashCode });
      expect(identify("CFDictionaryRef", NULL)).toEqual({ type: "CFDictionaryRef", value: null });
    });

    it("throws for a pointer whose type names no object", () => {
      expect(() => identify("SSL *", NULL)).toThrow("decoder 'hashCode' doesn't decode a value of type 'SSL *'");
      expect(() => identify("void *", NULL)).toThrow("CFTypeRef");
    });
  });
});
