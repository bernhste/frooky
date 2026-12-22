import type { ConstantSet } from "./constantNames";
import { decodeBitmask, decodeConstant } from "./constantNames";

describe("constantNames", () => {
  describe("decodeConstant()", () => {
    const constants = { NONE: 0, ONE: 1, UNO: 1, BIG: 2 ** 40, MINUS: -1 };

    it("finds the first constant declared with the value, by number and by decimal string", () => {
      expect(decodeConstant(1, constants)).toBe("ONE");
      expect(decodeConstant("1", constants)).toBe("ONE");
      expect(decodeConstant(0, constants)).toBe("NONE");
      expect(decodeConstant(-1, constants)).toBe("MINUS");
      expect(decodeConstant(String(2 ** 40), constants)).toBe("BIG");
    });

    it("returns the value itself without a constant", () => {
      expect(decodeConstant(7, constants)).toBe(7);
      expect(decodeConstant("01", constants)).toBe("01");
    });
  });

  describe("decodeBitmask()", () => {
    it("lists the set constants in declaration order and the remaining bits as hex", () => {
      const set: ConstantSet = { constants: { C: 4, A: 1, B: 2 } };
      expect(decodeBitmask(uint64(0x7), set)).toEqual(["C", "A", "B"]);
      expect(decodeBitmask(uint64(0x15), set)).toEqual(["C", "A", "0x10"]);
    });

    it("matches the constants with more bits first, and of those with as many the one declared first", () => {
      expect(decodeBitmask(uint64(0x101000), { constants: { O_DSYNC: 0x1000, O_SYNC: 0x101000 } })).toEqual(["O_SYNC"]);
      expect(decodeBitmask(uint64(0x7), { constants: { A: 0x3, B: 0x6 } })).toEqual(["A", "0x4"]);
      expect(decodeBitmask(uint64(0x7), { constants: { B: 0x6, A: 0x3 } })).toEqual(["B", "0x1"]);
    });

    it("decodes bits above 32, also of constants above 2^53 that are powers of two", () => {
      const set: ConstantSet = { constants: { LOW: 1, HIGH: 2 ** 40, TOP: 2 ** 63 } };
      expect(decodeBitmask(uint64("0x8000010000000001"), set)).toEqual(["LOW", "HIGH", "TOP"]);
      expect(decodeBitmask(uint64("0x200000000"), set)).toEqual(["0x200000000"]);
      expect(decodeBitmask(uint64("0x200000010"), set)).toEqual(["0x200000010"]);
    });

    it("shows a constant of 0 only if no bit is set", () => {
      const set: ConstantSet = { constants: { NONE: 0, A: 1 } };
      expect(decodeBitmask(uint64(0), set)).toEqual(["NONE"]);
      expect(decodeBitmask(uint64(1), set)).toEqual(["A"]);
      expect(decodeBitmask(uint64(0), { constants: { A: 1 } })).toEqual([]);
    });

    it("names the enum field first and uses up its bits", () => {
      const set: ConstantSet = { constants: { O_CREAT: 0x40, O_X: 0x2 }, enumMask: 0x3, enumConstants: { O_RDONLY: 0, O_WRONLY: 1, O_RDWR: 2 } };
      expect(decodeBitmask(uint64(0x42), set)).toEqual(["O_RDWR", "O_CREAT"]);
      expect(decodeBitmask(uint64(0x40), set)).toEqual(["O_RDONLY", "O_CREAT"]);
      expect(decodeBitmask(uint64(0x43), set)).toEqual(["O_CREAT", "O_X", "0x1"]);
    });
  });
});
