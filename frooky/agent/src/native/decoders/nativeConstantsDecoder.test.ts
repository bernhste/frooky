import { DEFAULT_DECODER_SETTINGS } from "../../shared/defaultValues";
import { NativeBitmaskPresetName } from "../../shared/frookySettings";
import { DecoderSettings } from "../../shared/frookySettings";
import { decodeBitmask } from "../../shared/decoders/constantNames";
import { itOnAndroid, onAndroid } from "../../shared/testSupport";
import { presetConstants } from "./nativeConstantPresets";
import { NativeDecoderResolver } from "./nativeDecoderResolver";

const decode = (type: string, settings: Partial<DecoderSettings>, value: NativePointer) =>
  NativeDecoderResolver.resolveDecoder({ type, settings: { ...DEFAULT_DECODER_SETTINGS, ...settings } }).decode(value).value;

// a negative int as the CPU passes it: sign-extended to 64 bits
const negative = (n: number): NativePointer => ptr(int64(n).toString());

describe("NativeConstantsDecoder", () => {
  const constants = { MODE_A: 1, MODE_B: 2, ERROR: -1 };

  it("decodes a value to the name of its constant", () => {
    expect(decode("int", { decoder: "constant", decoderOptions: { constants } }, ptr(2))).toBe("MODE_B");
  });

  it("decodes a negative value", () => {
    expect(decode("int", { decoder: "constant", decoderOptions: { constants } }, negative(-1))).toBe("ERROR");
  });

  it("decodes a value without a constant as the number", () => {
    expect(decode("int", { decoder: "constant", decoderOptions: { constants } }, ptr(7))).toBe(7);
  });

  it("reads a type frooky doesn't know as an int", () => {
    expect(decode("my_mode_t", { decoder: "constant", decoderOptions: { constants } }, negative(-1))).toBe("ERROR");
  });

  it("decodes the value as a number without constants", () => {
    expect(decode("int", { decoder: "constant" }, ptr(2))).toBe(2);
  });

  it("reads the value at the size and signedness of its type, call after call", () => {
    const decodeAs = (type: string, value: NativePointer) => decode(type, { decoder: "constant" }, value);
    for (let i = 0; i < 2; i++) {
      expect(decodeAs("int8_t", ptr(0x1ff))).toBe(-1);
      expect(decodeAs("uint8_t", ptr(0x1ff))).toBe(255);
      expect(decodeAs("short", ptr(0x18000))).toBe(-32768);
      expect(decodeAs("unsigned short", ptr(0x18000))).toBe(32768);
      expect(decodeAs("unsigned int", negative(-1))).toBe(4294967295);
      expect(decodeAs("long", negative(-2))).toBe("-2");
      expect(decodeAs("size_t", negative(-1))).toBe("18446744073709551615");
      expect(decodeAs("int64_t", ptr("0x8000000000000000"))).toBe("-9223372036854775808");
    }
  });

  it("compares 32-bit values by their bits, signed or unsigned, and prefers the exact number", () => {
    const decodeWith = (type: string, names: Record<string, number>, value: NativePointer) =>
      decode(type, { decoder: "constant", decoderOptions: { constants: names } }, value);
    expect(decodeWith("int", { TOP_BIT: 0x80000000 }, negative(-2147483648))).toBe("TOP_BIT");
    expect(decodeWith("int", { ALL: 0xffffffff, ERROR: -1 }, negative(-1))).toBe("ERROR");
    expect(decodeWith("unsigned int", { ERROR: -1 }, negative(-1))).toBe("ERROR");
    expect(decodeWith("unsigned int", { MAX: 0xffffffff }, negative(-1))).toBe("MAX");
    expect(decodeWith("int", { TOP_BIT: 0x80000000 }, ptr(0x7fffffff))).toBe(0x7fffffff);
    // a long has 64 bits
    expect(decodeWith("long", { TOP_BIT: 0x80000000 }, negative(-2147483648))).toBe("-2147483648");
  });

  it("decodes a 64-bit value without a constant as text, like without the decoder", () => {
    const settings = { decoder: "constant" as const, decoderOptions: { constants } };
    expect(decode("long", settings, ptr(2))).toBe("MODE_B");
    expect(decode("long", settings, negative(-1))).toBe("ERROR");
    for (const type of ["long", "size_t", "int64_t", "uint64_t"]) {
      expect(decode(type, settings, ptr(12))).toBe("12");
      expect(decode(type, settings, ptr(12))).toBe(decode(type, {}, ptr(12)));
    }
  });

  it("decodes socketDomain", () => {
    const inet6 = presetConstants("socketDomain", Process.platform, Process.arch)!.constants.AF_INET6;
    expect(decode("int", { decoder: "socketDomain" }, ptr(inet6))).toBe("AF_INET6");
  });

  it("uses the preset, not decoderOptions.constants", () => {
    expect(decode("int", { decoder: "socketDomain", decoderOptions: { constants } }, ptr(2))).toBe("AF_INET");
  });
});

describe("NativeBitmaskDecoder", () => {
  const constants = { READ: 0x1, WRITE: 0x2, EXEC: 0x4, NONE: 0 };

  it("decodes the names of the bits that are set, in the order of the constants", () => {
    expect(decode("int", { decoder: "bitmask", decoderOptions: { constants } }, ptr(0x5))).toEqual(["READ", "EXEC"]);
  });

  it("decodes 0 as the constant with value 0", () => {
    expect(decode("int", { decoder: "bitmask", decoderOptions: { constants } }, ptr(0))).toEqual(["NONE"]);
  });

  it("decodes 0 as an empty list without such a constant", () => {
    expect(decode("int", { decoder: "bitmask", decoderOptions: { constants: { READ: 1 } } }, ptr(0))).toEqual([]);
  });

  it("adds the bits no constant matches as hex", () => {
    expect(decode("int", { decoder: "bitmask", decoderOptions: { constants } }, ptr(0x103))).toEqual(["READ", "WRITE", "0x100"]);
  });

  it("matches a constant with several bits first and doesn't repeat its bits", () => {
    const withCombined = { LOW: 0x1, BOTH: 0x3 };
    expect(decode("int", { decoder: "bitmask", decoderOptions: { constants: withCombined } }, ptr(0x3))).toEqual(["BOTH"]);
  });

  it("only reads the bits of the declared type", () => {
    // an int's upper register bits are undefined
    expect(decode("int", { decoder: "bitmask", decoderOptions: { constants } }, ptr("0xffffffff00000001"))).toEqual(["READ"]);
    expect(decode("uint8_t", { decoder: "bitmask", decoderOptions: { constants } }, ptr(0x101))).toEqual(["READ"]);
  });

  it("decodes the value as a number without constants", () => {
    expect(() => decode("int", { decoder: "constant", decoderOptions: { enum: "LAPolicy" } }, ptr(1))).toThrow(
      "'enum: LAPolicy' is only possible on iOS",
    );
    expect(decode("int", { decoder: "bitmask" }, ptr(5))).toBe(5);
    expect(decode("unsigned long", { decoder: "bitmask" }, ptr(5))).toBe("5");
  });

  // the values of this process's platform: Android (Linux) or iOS (Darwin)
  describe("presets", () => {
    const arm = Process.arch === "arm64";
    const value = (linux: number, darwin: number) => ptr(onAndroid ? linux : darwin);

    it("decodes openFlags with its access mode", () => {
      expect(decode("int", { decoder: "openFlags" }, value(0x241, 0x601))).toEqual(["O_WRONLY", "O_CREAT", "O_TRUNC"]);
      expect(decode("int", { decoder: "openFlags" }, ptr(0x0))).toEqual(["O_RDONLY"]);
      expect(decode("int", { decoder: "openFlags" }, value(0x80002, 0x1000002))).toEqual(["O_RDWR", "O_CLOEXEC"]);
    });

    it("decodes the open flags whose value depends on the platform and architecture", () => {
      expect(decode("int", { decoder: "openFlags" }, value(arm ? 0x4000 : 0x10000, 0x100000))).toEqual(["O_RDONLY", "O_DIRECTORY"]);
    });

    // on Darwin, O_SYNC and O_DSYNC are separate bits
    itOnAndroid("decodes O_SYNC without O_DSYNC, which it includes", () => {
      expect(decode("int", { decoder: "openFlags" }, ptr(0x101001))).toEqual(["O_WRONLY", "O_SYNC"]);
    });

    it("decodes mmapProt", () => {
      expect(decode("int", { decoder: "mmapProt" }, ptr(0x3))).toEqual(["PROT_READ", "PROT_WRITE"]);
      expect(decode("int", { decoder: "mmapProt" }, ptr(0x0))).toEqual(["PROT_NONE"]);
    });

    it("decodes mmapFlags", () => {
      expect(decode("int", { decoder: "mmapFlags" }, value(0x22, 0x1002))).toEqual(["MAP_PRIVATE", "MAP_ANONYMOUS"]);
    });

    it("decodes dlopenFlags", () => {
      expect(decode("int", { decoder: "dlopenFlags" }, value(0x102, 0xa))).toEqual(["RTLD_NOW", "RTLD_GLOBAL"]);
    });

    it("decodes socketType", () => {
      // Darwin has no flags above the socket type
      expect(decode("int", { decoder: "socketType" }, value(0x80001, 0x1))).toEqual(onAndroid ? ["SOCK_STREAM", "SOCK_CLOEXEC"] : ["SOCK_STREAM"]);
    });
  });

  describe("preset tables per platform", () => {
    const flags = (name: NativeBitmaskPresetName, platform: string, arch: string, bits: number) =>
      decodeBitmask(uint64(bits), presetConstants(name, platform, arch)!);

    it("has the open flags of Linux per architecture", () => {
      expect(flags("openFlags", "linux", "arm64", 0x4000)).toEqual(["O_RDONLY", "O_DIRECTORY"]);
      expect(flags("openFlags", "linux", "x64", 0x10000)).toEqual(["O_RDONLY", "O_DIRECTORY"]);
    });

    it("has the open flags of Darwin", () => {
      expect(flags("openFlags", "darwin", "arm64", 0x1000601)).toEqual(["O_WRONLY", "O_CREAT", "O_TRUNC", "O_CLOEXEC"]);
      expect(flags("openFlags", "darwin", "arm64", 0x40100000)).toEqual(["O_RDONLY", "O_SEARCH"]);
    });

    it("has the mmap, dlopen and socket constants of Darwin", () => {
      expect(flags("mmapFlags", "darwin", "arm64", 0x1002)).toEqual(["MAP_PRIVATE", "MAP_ANONYMOUS"]);
      expect(flags("mmapProt", "darwin", "arm64", 0x5)).toEqual(["PROT_READ", "PROT_EXEC"]);
      expect(flags("dlopenFlags", "darwin", "arm64", 0xa)).toEqual(["RTLD_NOW", "RTLD_GLOBAL"]);
      expect(flags("socketType", "darwin", "arm64", 0x1)).toEqual(["SOCK_STREAM"]);
      expect(presetConstants("socketDomain", "darwin", "arm64")!.constants.AF_INET6).toBe(30);
    });

    it("has no values for other architectures and other platforms", () => {
      expect(presetConstants("openFlags", "linux", "mips")).toBeUndefined();
      expect(presetConstants("openFlags", "windows", "x64")).toBeUndefined();
    });
  });
});
