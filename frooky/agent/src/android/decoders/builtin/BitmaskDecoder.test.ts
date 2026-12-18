import Java from "frida-java-bridge";
import { DEFAULT_DECODER_SETTINGS } from "../../../shared/defaultValues";
import { logger } from "../../../shared/logger";
import { BitmaskDecoder } from "./BitmaskDecoder";

const PURPOSES = { PURPOSE_ENCRYPT: 1, PURPOSE_DECRYPT: 2, PURPOSE_SIGN: 4, PURPOSE_VERIFY: 8 };

// `constants: null` decodes without `decoderOptions`
const decode = (type: string, value: unknown, constants: Record<string, number> | null = PURPOSES) =>
  new BitmaskDecoder({ type, settings: { ...DEFAULT_DECODER_SETTINGS, decoderOptions: constants ? { constants } : undefined } }).decode(
    value as Java.Wrapper,
  ).value;

describe("BitmaskDecoder", () => {
  it("decodes an int to the names of its bits, in the order of the constants", () => {
    expect(decode("int", 3)).toEqual(["PURPOSE_ENCRYPT", "PURPOSE_DECRYPT"]);
    expect(decode("int", 12)).toEqual(["PURPOSE_SIGN", "PURPOSE_VERIFY"]);
  });

  it("decodes value after value with one decoder", () => {
    const decoder = new BitmaskDecoder({ type: "int", settings: { ...DEFAULT_DECODER_SETTINGS, decoderOptions: { constants: PURPOSES } } });
    const decodeWith = (value: number) => decoder.decode(value as unknown as Java.Wrapper).value;

    expect(decodeWith(5)).toEqual(["PURPOSE_ENCRYPT", "PURPOSE_SIGN"]);
    expect(decodeWith(0x18)).toEqual(["PURPOSE_VERIFY", "0x10"]);
    expect(decodeWith(5)).toEqual(["PURPOSE_ENCRYPT", "PURPOSE_SIGN"]);
  });

  it("adds bits without a constant as hex", () => {
    expect(decode("int", 0x101)).toEqual(["PURPOSE_ENCRYPT", "0x100"]);
  });

  it("reads a negative int as its 32 bits", () => {
    expect(decode("int", -2147483647, { HIGH: 0x80000000, LOW: 1 })).toEqual(["HIGH", "LOW"]);
  });

  it("reads a long, also with the sign bit set", () => {
    expect(decode("long", 0x100000001, { BIT_32: 0x100000000, BIT_0: 1 })).toEqual(["BIT_32", "BIT_0"]);
    expect(decode("long", "-9223372036854775807", { BIT_0: 1 })).toEqual(["BIT_0", "0x8000000000000000"]);
  });

  it("reads a char, which Frida passes as a string of one character", () => {
    expect(decode("char", "\u0003")).toEqual(["PURPOSE_ENCRYPT", "PURPOSE_DECRYPT"]);
  });

  it("decodes 0 as the constant with value 0, or as an empty list", () => {
    expect(decode("int", 0, { NONE: 0, A: 1 })).toEqual(["NONE"]);
    expect(decode("int", 0)).toEqual([]);
  });

  it("decodes with the fields of decoderOptions.class that match decoderOptions.fields", () => {
    const KeyProperties = Java.use("android.security.keystore.KeyProperties");
    const purposes: number = KeyProperties.PURPOSE_SIGN.value | KeyProperties.PURPOSE_VERIFY.value;
    const decoder = new BitmaskDecoder({
      type: "int",
      settings: { ...DEFAULT_DECODER_SETTINGS, decoderOptions: { class: "android.security.keystore.KeyProperties", fields: "PURPOSE_*" } },
    });

    expect(decoder.decode(purposes as unknown as Java.Wrapper).value).toEqual(["PURPOSE_SIGN", "PURPOSE_VERIFY"]);
  });

  it("decodes with the fields of the hooked class without decoderOptions.class", () => {
    const Modifier = Java.use("java.lang.reflect.Modifier");
    const modifiers: number = Modifier.PUBLIC.value | Modifier.STATIC.value;
    const decoder = new BitmaskDecoder({ type: "int", declaringClass: "java.lang.reflect.Modifier", settings: DEFAULT_DECODER_SETTINGS });

    expect([...(decoder.decode(modifiers as unknown as Java.Wrapper).value as string[])].sort()).toEqual(["PUBLIC", "STATIC"]);
  });

  it("returns the value as is, with one warning, for a class that isn't found", () => {
    const warnSpy = spyOn(logger, "warn");
    try {
      const decoder = new BitmaskDecoder({
        type: "int",
        settings: { ...DEFAULT_DECODER_SETTINGS, decoderOptions: { class: "com.example.Missing" } },
      });

      expect(decoder.decode(3 as unknown as Java.Wrapper).value).toBe(3);
      expect(decoder.decode(5 as unknown as Java.Wrapper).value).toBe(5);
      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("returns the value as is without constants or for a value that is no integer", () => {
    expect(decode("int", 3, null)).toBe(3);
    expect(decode("java.lang.String", "abc")).toBe("abc");
  });

  it("throws for an array and an object, whose wrappers can't be sent in an event", () => {
    const flags = Java.array("int", [1, 2]);
    const list = Java.use("java.util.ArrayList").$new();

    expect(() => decode("[I", flags)).toThrow("int[] is no primitive value");
    expect(() => decode("[Z", Java.array("boolean", [true]))).toThrow("boolean[] is no primitive value");
    expect(() => decode("java.util.List", list)).toThrow("java.util.List is no primitive value");
  });
});
