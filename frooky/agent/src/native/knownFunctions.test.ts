import { DEFAULT_BASE_DECODER_SETTINGS } from "../shared/defaultValues";
import { NativeDecoderResolver } from "./decoders/nativeDecoderResolver";
import { describeKnownFunction, knownDeclaration, KnownLibrary } from "./knownFunctions";

const LIBRARIES: KnownLibrary[] = [
  {
    modules: ["libc.so", "libsystem_*.dylib"],
    functions: {
      read: {
        params: [
          ["int", "fd", { decoder: "fd" }],
          ["void *", "buf", { direction: "out", slice: { length: "$ret" } }],
          ["size_t", "count"],
        ],
        returns: ["ssize_t", { errno: true }],
      },
      getenv: { params: [["const char *", "name"]], returns: "char *" },
      exit: { params: [["int", "status"]] },
    },
  },
  {
    functions: {
      SSL_write: {
        params: [
          ["const void *", "buf", { slice: { length: "num" } }],
          ["int", "num"],
          ["void *", "context"],
        ],
        returns: "int",
      },
    },
  },
];

const known = (moduleName: string, symbol: string, settings = {}) =>
  knownDeclaration(LIBRARIES, moduleName, symbol, { ...DEFAULT_BASE_DECODER_SETTINGS, ...settings });

describe("knownDeclaration", () => {
  it("finds a function in the modules that export it, also by a pattern", () => {
    expect(known("libc.so", "read")?.params?.map(({ type, name }) => `${type} ${name}`)).toEqual(["int fd", "void * buf", "size_t count"]);
    expect(known("libsystem_kernel.dylib", "read")).toBeDefined();
    expect(known("libapp.so", "read")).toBeUndefined();
  });

  it("finds a function of a library without modules in every module", () => {
    expect(known("libapp.so", "SSL_write")).toBeDefined();
  });

  it("doesn't find an unknown function or a property of every object", () => {
    expect(known("libc.so", "unknown")).toBeUndefined();
    expect(known("libc.so", "toString")).toBeUndefined();
  });

  it("applies the decoder settings of the hook", () => {
    const declaration = known("libc.so", "getenv", { maxLength: 7 });
    expect(declaration?.params?.[0].settings.maxLength).toBe(7);
    expect(declaration?.returns?.settings.maxLength).toBe(7);
  });

  it("applies the decoder of the hook to texts and buffers only", () => {
    const decoders = (moduleName: string, symbol: string) =>
      known(moduleName, symbol, { decoder: "hex" })?.params?.map(({ settings }) => settings.decoder);
    expect(decoders("libc.so", "read")).toEqual(["fd", "hex", undefined]);
    expect(decoders("libc.so", "getenv")).toEqual(["hex"]);
    expect(decoders("libapp.so", "SSL_write")).toEqual(["hex", undefined, undefined]);
    const returns = known("libc.so", "read", { decoder: "hex" })?.returns;
    expect(returns?.errno).toBe(true);
    expect(returns?.settings.decoder).toBeUndefined();
  });

  it("describes a function like its C declaration", () => {
    expect(describeKnownFunction("read", known("libc.so", "read")!)).toBe("ssize_t read(int fd, void *buf, size_t count)");
    expect(describeKnownFunction("exit", known("libc.so", "exit")!)).toBe("void exit(int status)");
  });

  it("gives declarations every value of which has a decoder", () => {
    for (const { params, returns } of [known("libc.so", "read")!, known("libapp.so", "SSL_write")!]) {
      for (const decodable of [...params!, returns!]) expect(() => NativeDecoderResolver.resolveDecoder(decodable)).not.toThrow();
    }
  });
});
