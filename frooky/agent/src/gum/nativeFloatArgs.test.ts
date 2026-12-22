import type { Param } from "../shared/decoders/decodable";
import { DEFAULT_DECODER_SETTINGS } from "../shared/defaultValues";
import {
  areFridaArgs,
  callingConvention,
  collectArgs,
  fridaArgCount,
  planArgSlots,
  planFloatRetTypeSlot,
  readFloatArgBits,
  usesSeparateFloatRegisterFile,
} from "./nativeFloatArgs";

const param = (type: string): Param => ({ type, direction: "in", settings: DEFAULT_DECODER_SETTINGS });

function xmmBufferFor(value: number, byteLength: 4 | 8): ArrayBuffer {
  // A real XMM register is 128 bits; only the low bytes matter for a scalar float/double.
  const buffer = new ArrayBuffer(16);
  const view = new DataView(buffer);
  if (byteLength === 4) {
    view.setFloat32(0, value, true);
  } else {
    view.setFloat64(0, value, true);
  }
  return buffer;
}

describe("planArgSlots", () => {
  it("returns an empty array when there are no params", () => {
    expect(planArgSlots(undefined)).toEqual([]);
  });

  it("indexes int/pointer-class params in their own sequence, independent of float/double params", () => {
    // f(int a, double b, int c, float d, int e): a=int0, b=float0, c=int1, d=float1, e=int2
    const slots = planArgSlots([param("int"), param("double"), param("int"), param("float"), param("int")]);
    expect(slots).toEqual([
      { kind: "int", argIndex: 0 },
      { kind: "float", fpIndex: 0, byteLength: 8 },
      { kind: "int", argIndex: 1 },
      { kind: "float", fpIndex: 1, byteLength: 4 },
      { kind: "int", argIndex: 2 },
    ]);
  });

  it("plans a value of `types` as the type it stands for", () => {
    expect(planArgSlots([{ type: "GLfloat", cType: "float" }, param("int")])).toEqual([
      { kind: "float", fpIndex: 0, byteLength: 4 },
      { kind: "int", argIndex: 0 },
    ]);
    expect(planFloatRetTypeSlot({ type: "GLdouble", cType: "double" })).toEqual({ fpIndex: 0, byteLength: 8 });
  });

  it("does not treat a pointer to a float as a by-value float", () => {
    expect(planArgSlots([param("float *")])).toEqual([{ kind: "int", argIndex: 0 }]);
  });
});

// Checked against the code clang compiles for each platform.
describe("planArgSlots() for more arguments than registers", () => {
  const place = (types: string[], platform: string, arch: string) => {
    const convention = callingConvention(platform, arch);
    return planArgSlots(types.map(param), convention).map((slot) => {
      if (slot.kind === "float") return `fp${slot.fpIndex}`;
      if (slot.kind === "int") return `r${slot.argIndex}`;
      return `sp+${(slot.argIndex - convention.intRegisters) * 8 + slot.bitOffset / 8}`;
    });
  };

  it("puts integers after the 8th on arm64 and after the 6th on x86_64 on the stack", () => {
    const ints = Array(10).fill("int");
    expect(place(ints, "linux", "arm64").slice(7)).toEqual(["r7", "sp+0", "sp+8"]);
    expect(place(ints, "linux", "x64").slice(5)).toEqual(["r5", "sp+0", "sp+8", "sp+16", "sp+24"]);
  });

  it("packs the stack by size on Apple's arm64, aligning each argument", () => {
    const types = [...Array(8).fill("int"), "int", "char", "bool", "short", "char", "long", "char *", "int"];
    expect(place(types, "darwin", "arm64").slice(8)).toEqual(["sp+0", "sp+4", "sp+5", "sp+6", "sp+8", "sp+16", "sp+24", "sp+32"]);
    expect(place(types, "linux", "arm64").slice(8)).toEqual(["sp+0", "sp+8", "sp+16", "sp+24", "sp+32", "sp+40", "sp+48", "sp+56"]);
  });

  it("puts floats after the 8th on the stack, together with the integers", () => {
    const types = [...Array(8).fill("int"), ...Array(8).fill("double"), "float", "int", "double"];
    expect(place(types, "linux", "arm64").slice(15)).toEqual(["fp7", "sp+0", "sp+8", "sp+16"]);
    expect(place(types, "darwin", "arm64").slice(15)).toEqual(["fp7", "sp+0", "sp+4", "sp+8"]);
    expect(place(types, "linux", "x64").slice(15)).toEqual(["fp7", "sp+16", "sp+24", "sp+32"]);
  });

  it("uses the size of the type that a name of `types` stands for", () => {
    const params = [...Array(8).fill(param("int")), { type: "Flag", cType: "char" }, { type: "Flag", cType: "char" }];
    expect(planArgSlots(params, callingConvention("darwin", "arm64")).slice(8)).toEqual([
      { kind: "stack", argIndex: 8, bitOffset: 0, byteLength: 1 },
      { kind: "stack", argIndex: 8, bitOffset: 8, byteLength: 1 },
    ]);
  });

  it("tells which of Frida's args[] are needed, and if they are the parameters as they are", () => {
    const ints = Array(10).fill("int").map(param);
    const [android, ios] = [callingConvention("linux", "arm64"), callingConvention("darwin", "arm64")];
    expect([planArgSlots(ints, android), planArgSlots(ints, ios)].map(fridaArgCount)).toEqual([10, 9]);
    expect([planArgSlots(ints, android), planArgSlots(ints, ios)].map(areFridaArgs)).toEqual([true, false]);
    expect(areFridaArgs(planArgSlots([param("int"), param("float")]))).toBe(false);
    expect(fridaArgCount(planArgSlots([param("float")]))).toBe(0);
  });
});

describe("planFloatRetTypeSlot", () => {
  it("returns undefined when there is no returns", () => {
    expect(planFloatRetTypeSlot(undefined)).toBeUndefined();
  });

  it("returns fpIndex 0 for a float returns", () => {
    expect(planFloatRetTypeSlot({ type: "float" })).toEqual({ fpIndex: 0, byteLength: 4 });
  });

  it("returns fpIndex 0 for a double returns", () => {
    expect(planFloatRetTypeSlot({ type: "double" })).toEqual({ fpIndex: 0, byteLength: 8 });
  });

  it("returns undefined for a non-float returns", () => {
    expect(planFloatRetTypeSlot({ type: "int" })).toBeUndefined();
  });

  it("does not treat a pointer to a float as a by-value float return", () => {
    expect(planFloatRetTypeSlot({ type: "float *" })).toBeUndefined();
  });
});

describe("usesSeparateFloatRegisterFile", () => {
  it("is true for x86-64 (detected via rax)", () => {
    expect(usesSeparateFloatRegisterFile({ rax: ptr(0) } as unknown as CpuContext)).toBe(true);
  });

  it("is true for arm64-v8a (detected via x0)", () => {
    expect(usesSeparateFloatRegisterFile({ x0: ptr(0) } as unknown as CpuContext)).toBe(true);
  });

  it("is false for 32-bit x86, even though Ia32CpuContext also exposes xmm0-7", () => {
    // cdecl passes float/double arguments on the stack, not in xmm registers
    const context = { eax: ptr(0), xmm0: xmmBufferFor(1, 4) } as unknown as CpuContext;
    expect(usesSeparateFloatRegisterFile(context)).toBe(false);
  });

  it("is false for 32-bit ARM, even though ArmCpuContext also exposes d0-d31/s0-s31", () => {
    // Android's softfp ABI shares the general-purpose registers between int and float args.
    const context = { r0: ptr(0), d0: 1 } as unknown as CpuContext;
    expect(usesSeparateFloatRegisterFile(context)).toBe(false);
  });

  it("infers from Process.arch when context is omitted", () => {
    const expected = Process.arch === "arm64" || Process.arch === "x64";
    expect(usesSeparateFloatRegisterFile()).toBe(expected);
  });
});

describe("readFloatArgBits", () => {
  it("reads a float from an x86-64 xmm register (ArrayBuffer)", () => {
    const context = { pc: ptr(0), sp: ptr(0), xmm0: xmmBufferFor(1.5, 4) } as unknown as CpuContext;
    const bits = readFloatArgBits(context, { fpIndex: 0, byteLength: 4 });
    expect(bits).not.toBeNull();
    // 1.5 as float32 bits is 0x3fc00000.
    expect(bits).toEqual(ptr(0x3fc00000));
  });

  it("reads a double from a different xmm register by index", () => {
    const context = { pc: ptr(0), sp: ptr(0), xmm1: xmmBufferFor(1, 8) } as unknown as CpuContext;
    const bits = readFloatArgBits(context, { fpIndex: 1, byteLength: 8 });
    expect(bits).not.toBeNull();
    // 1.0 as float64 bits is 0x3ff0000000000000.
    expect(bits).toEqual(ptr("0x3ff0000000000000"));
  });

  it("reads a double from arm64's d<n> register (already a decoded JS number)", () => {
    const context = { x0: ptr(0), d0: 1 } as unknown as CpuContext;
    const bits = readFloatArgBits(context, { fpIndex: 0, byteLength: 8 });
    expect(bits).not.toBeNull();
    expect(bits).toEqual(ptr("0x3ff0000000000000"));
  });

  it("reads a float from arm64's s<n> register", () => {
    const context = { x0: ptr(0), s0: 1.5 } as unknown as CpuContext;
    const bits = readFloatArgBits(context, { fpIndex: 0, byteLength: 4 });
    expect(bits).not.toBeNull();
    expect(bits).toEqual(ptr(0x3fc00000));
  });

  it("returns null for a context with no recognizable float register at all", () => {
    const context = { eax: ptr(0) } as unknown as CpuContext;
    expect(readFloatArgBits(context, { fpIndex: 0, byteLength: 4 })).toBeNull();
  });
});

describe("collectArgs", () => {
  it("reads float/double params from the FP registers and the others from args[] by their int position", () => {
    // f(int a, double b, int c): args[] holds a and c, b is in the first FP register
    const slots = planArgSlots([param("int"), param("double"), param("int")]);
    const context = { pc: ptr(0), sp: ptr(0), xmm0: xmmBufferFor(2.5, 8) } as unknown as CpuContext;

    const collected = collectArgs([ptr(1), ptr(3)], context, slots);

    expect(collected.map((value) => value.toString())).toEqual([
      ptr(1).toString(),
      readFloatArgBits(context, { fpIndex: 0, byteLength: 8 })!.toString(),
      ptr(3).toString(),
    ]);
  });

  it("reads the params on the stack from the words after the integer registers", () => {
    const ios = callingConvention("darwin", "arm64");
    const types = [...Array(8).fill("long"), "char", "bool", "short", "int", "float"];
    const slots = planArgSlots(types.map(param), ios);
    // char 0x11, bool 1, short 0x2233, int 0x44556677 in one word, then the float 1.5
    const stack = [ptr("0x4455667722330111"), ptr("0xffffffff00000000").or(0)];
    const floatSlots = planArgSlots([...types.slice(0, 12), ...Array(9).fill("float")].map(param), ios);

    expect(collectArgs([...Array(8).fill(ptr(0)), ...stack], {} as CpuContext, slots.slice(0, 12)).slice(8)).toEqual([
      ptr(0x11),
      ptr(1),
      ptr(0x2233),
      ptr(0x44556677),
    ]);
    expect(collectArgs([...Array(9).fill(ptr(0)), ptr("0xaaaaaaaa3fc00000")], {} as CpuContext, floatSlots.slice(-1))).toEqual([ptr(0x3fc00000)]);
  });
});
