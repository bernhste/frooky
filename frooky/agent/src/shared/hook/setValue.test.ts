import { DEFAULT_DECODER_SETTINGS } from "../defaultValues";
import type { RetType } from "../decoders/decodable";
import type { SetBytes } from "../frookySettings";
import { normalizeInputParams } from "../inputParsing/inputDecodableTypes";
import { logger } from "../logger";
import { integerBits, isSetBytes, isSetMap, setBytes, setInteger, setNumber, warnSetNotSupported } from "./setValue";

const hex = (bytes: SetBytes) => Array.from(setBytes(bytes));

describe("setBytes()", () => {
  it("reads hex with and without a prefix", () => {
    expect(hex({ hex: "0f23" })).toEqual([0x0f, 0x23]);
    expect(hex({ hex: "0x0f23" })).toEqual([0x0f, 0x23]);
    expect(hex({ hex: "x0f23" })).toEqual([0x0f, 0x23]);
    expect(hex({ hex: "0F 23" })).toEqual([0x0f, 0x23]);
    expect(hex({ hex: "" })).toEqual([]);
  });

  it("rejects hex that isn't whole bytes", () => {
    expect(() => setBytes({ hex: "0f2" })).toThrow(/odd number of digits/);
    expect(() => setBytes({ hex: "0fzz" })).toThrow(/isn't a hex digit/);
  });

  it("reads base64", () => {
    expect(hex({ base64: "ZnJvb2t5" })).toEqual([0x66, 0x72, 0x6f, 0x6f, 0x6b, 0x79]);
  });
});

describe("isSetBytes() and isSetMap()", () => {
  it("tells { hex: ... } and { base64: ... } from the fields of a map", () => {
    expect(isSetBytes({ hex: "0f" })).toBe(true);
    expect(isSetBytes({ base64: "AAEC" })).toBe(true);
    expect(isSetBytes({ hex: "0f", base64: "AAEC" })).toBe(false);
    expect(isSetBytes({ Host: "example.org" })).toBe(false);
    expect(isSetBytes(["0f"])).toBe(false);
    expect(isSetMap({ Host: "example.org" })).toBe(true);
    expect(isSetMap({ hex: "0f" })).toBe(false);
    expect(isSetMap(null)).toBe(false);
  });
});

describe("warnSetNotSupported()", () => {
  const returns: RetType = { type: "int", settings: { ...DEFAULT_DECODER_SETTINGS, set: 1 } };

  it("names the parameters and the return value a hook kind can't change", () => {
    const warnSpy = spyOn(logger, "warn");
    try {
      const params = normalizeInputParams([
        ["Int", "value", { set: 7 }],
        ["Int", "other"],
      ]);
      warnSetNotSupported("MastgTest.receiveInt", "Swift", params, returns);
      expect(warnSpy.mock.calls.length).toBe(1);
      const message = String(warnSpy.mock.calls[0][0]);
      expect(message).toContain("'set' on the parameter 'Int value', the return value");
      expect(message).toContain("Swift hooks can't change values yet");
      expect(message).not.toContain("other");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("says nothing without a 'set'", () => {
    const warnSpy = spyOn(logger, "warn");
    try {
      warnSetNotSupported("MastgTest.receiveInt", "Swift", normalizeInputParams([["Int", "value"]]), undefined);
      expect(warnSpy.mock.calls.length).toBe(0);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe("setInteger()", () => {
  const large = (text: string) => ({ $integer: text });

  it("reads an integer that the host sent as text exactly", () => {
    expect(setInteger("int64_t", large("9007199254740993"), 64, true).toString()).toBe("9007199254740993");
    expect(integerBits(setInteger("uint64_t", large("18446744073709551615"), 64, false)).toString()).toBe("0xffffffffffffffff");
    expect(setNumber("double", large("9007199254740992"))).toBe(9007199254740992);
    expect(isSetMap(large("9007199254740993"))).toBe(false);
  });

  it("checks the range of the type", () => {
    expect(() => setInteger("int64_t", large("9223372036854775808"), 64, true)).toThrow(
      "can't set int64_t to 9223372036854775808: is out of the range -9223372036854775808 to 9223372036854775807",
    );
    expect(() => setInteger("uint64_t", large("18446744073709551616"), 64, false)).toThrow("is out of the range");
    expect(() => setInteger("uint8_t", -1, 8, false)).toThrow("is out of the range 0 to 255");
  });

  it("takes -1 for all bits of an unsigned 64-bit type", () => {
    expect(integerBits(setInteger("size_t", -1, 64, false)).toString()).toBe("0xffffffffffffffff");
  });
});
