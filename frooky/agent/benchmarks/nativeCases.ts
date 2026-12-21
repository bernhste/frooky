import { InputSettings } from "../src/shared/inputParsing/inputSettings";
import { InputNativeHook } from "../src/shared/inputParsing/inputNativeHookCollection";
import { BenchmarkCase, PrepareCalls, runOnNewThread } from "./harness";

// lfind() is a native loop that every platform has, also where a CModule can't be compiled. It calls the comparison
// function once per element until this returns 0, here never, as the target returns its first argument.
const lfindAddress = Module.getGlobalExportByName("lfind");
const lfind = new NativeFunction(lfindAddress, "pointer", ["pointer", "pointer", "pointer", "size_t", "pointer"]);
export const CALLING_MODULE = Process.getModuleByAddress(lfindAddress).name;
const OTHER_MODULE = Process.getModuleByAddress(Module.getGlobalExportByName(Process.platform === "darwin" ? "objc_msgSend" : "dlopen")).name;

const SHORT_TEXT = Memory.allocUtf8String("frooky-secret-42");
const LONG_TEXT = Memory.allocUtf8String("x".repeat(1000));

export const MATCHING = { callerFilter: { equals: CALLING_MODULE } };
export const NOT_MATCHING = { callerFilter: { equals: OTHER_MODULE } };
export const NEGATED = { callerFilter: { not: { equals: CALLING_MODULE } } };
// One address range for every other module of the process.
export const MANY_MODULES = { callerFilter: { matches: `^(?!${CALLING_MODULE.replace(/\./g, "\\.")}$)` } };

export function callThroughLfind(target: NativePointer, firstArgument = SHORT_TEXT): PrepareCalls {
  return (count) => {
    const elements = Memory.alloc(8).writeU64(count);
    return { call: () => lfind(firstArgument, SHORT_TEXT, elements, 1, target) };
  };
}

const libc = (name: string, ...argTypes: NativeFunctionArgumentType[]): NativeFunction<number, any[]> =>
  new NativeFunction(Module.getGlobalExportByName(name), "int", argTypes);

// The hook's first argument and how a decoder of the hook file reads it, by the name of the case.
function decodedArguments(): [name: string, argument: NativePointer, type: string, settings: object][] {
  const bytes = Memory.alloc(1000);
  for (let i = 0; i < 1000; i++) bytes.add(i).writeU8((i * 37) % 256);
  // "frooky-secret-42" and 999 times "x".
  const [shortBase64, longBase64] = ["ZnJvb2t5LXNlY3JldC00Mg==", "eHh4".repeat(333)].map((text) => Memory.allocUtf8String(text));
  const file = libc("open", "pointer", "int")(Memory.allocUtf8String("/dev/null"), 0);
  const sockets = Memory.alloc(8);
  const [AF_UNIX, SOCK_STREAM] = [1, 1];
  libc("socketpair", "int", "int", "int", "pointer")(AF_UNIX, SOCK_STREAM, 0, sockets);
  const IS_DARWIN = Process.platform === "darwin";
  const socketAddress = (family: number, size: number, address: number[]) => {
    const struct = Memory.alloc(size);
    if (IS_DARWIN) struct.writeU8(size).add(1).writeU8(family);
    else struct.writeU16(family);
    struct.add(2).writeByteArray(address);
    return struct;
  };
  const ipv4 = socketAddress(2, 16, [0x01, 0xbb, 10, 0, 2, 16]);
  const ipv6 = socketAddress(
    IS_DARWIN ? 30 : 10,
    28,
    [0x01, 0xbb, 0, 0, 0, 0, 0x2a, 0, 0x14, 0x50, 0x40, 0x0a, 8, 0x0b, 0, 0, 0, 0, 0, 0, 0x20, 0x0e],
  );
  const constants = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`CONSTANT_${i}`, i]));
  const flags = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`FLAG_${i}`, 2 ** i]));
  return [
    ["16 bytes as hex", bytes, "const void *", { decoder: "hex", slice: { length: 16 } }],
    ["1000 bytes as hex", bytes, "const void *", { decoder: "hex", slice: { length: 1000 } }],
    ["an int as hex", ptr(42), "int", { decoder: "hex" }],
    ["Base64 of 16 bytes", shortBase64, "const char *", { decoder: "base64" }],
    ["Base64 of 999 bytes", longBase64, "const char *", { decoder: "base64" }],
    ["the fd of a file", ptr(file), "int", { decoder: "fd" }],
    ["the fd of a socket", ptr(sockets.readS32()), "int", { decoder: "fd" }],
    ["an IPv4 address", ipv4, "const struct sockaddr *", { decoder: "sockaddr" }],
    ["an IPv6 address", ipv6, "const struct sockaddr *", { decoder: "sockaddr" }],
    ["a constant", ptr(29), "int", { decoder: { constant: constants } }],
    ["a bitmask of 4 flags", ptr(0x10000421), "int", { decoder: { bitmask: flags } }],
    ["the flags of open()", ptr(IS_DARWIN ? 0x1000601 : 0x80241), "int", { decoder: "openFlags" }],
  ];
}

function frida(target: NativePointer, callbacks: ScriptInvocationListenerCallbacks): Pick<BenchmarkCase, "attach" | "calls"> {
  return {
    calls: "notHooked",
    attach() {
      const listener = Interceptor.attach(target, callbacks);
      return () => listener.detach();
    },
  };
}

let emptyListener: CModule | undefined;

export function nativeCases(module: Module, target: NativePointer): BenchmarkCase[] {
  const prepareCalls = callThroughLfind(target);
  const offset = target.sub(module.base).toUInt32();
  const hook = (settings: InputSettings = {}, declaration: object = {}) => ({
    prepareCalls,
    config: { hookCollections: [{ module: module.name, hooks: [{ offset, settings, ...declaration } as InputNativeHook] }] },
  });
  const int = { params: [["int", "value"]] };
  const text = (decoderSettings = {}) => ({ params: [["const char *", "text", decoderSettings]] });
  const cases: Omit<BenchmarkCase, "runOnThread">[] = [
    { name: "not hooked", calls: "notHooked", prepareCalls },
    { name: "Frida only: empty onEnter in C", prepareCalls, ...frida(target, {}) },
    { name: "Frida only: empty onEnter", prepareCalls, ...frida(target, { onEnter() {} }) },
    { name: "Frida only: empty onEnter and onLeave", prepareCalls, ...frida(target, { onEnter() {}, onLeave() {} }) },
    { name: "hook without params", calls: "recorded", ...hook() },
    { name: "hook with an int", calls: "recorded", ...hook({}, int) },
    { name: "hook with an int and a return value", calls: "recorded", ...hook({}, { ...int, returns: "int" }) },
    { name: "hook with an int, events sent to the host", calls: "recorded", sendsEvents: true, ...hook({}, int) },
    { name: "hook with a string of 16 bytes", calls: "recorded", ...hook({}, text()) },
    { name: "hook with a string of 1000 bytes", calls: "recorded", ...hook({}, text()), prepareCalls: callThroughLfind(target, LONG_TEXT) },
    ...decodedArguments().map(([name, argument, type, decoderSettings]) => ({
      name: `hook with ${name}`,
      calls: "recorded" as const,
      ...hook({}, { params: [[type, "value", decoderSettings]] }),
      prepareCalls: callThroughLfind(target, argument),
    })),
    { name: "hook with an int, nativeStackTrace", calls: "recorded", ...hook({ nativeStackTrace: true }, int) },
    { name: "argFilter drops", calls: "dropped", ...hook({}, { params: [["int", "value", { argFilter: { equals: 1 } }]] }) },
    {
      name: "argFilter of the second param drops, after a string of 1000 bytes",
      calls: "dropped",
      ...hook(
        {},
        {
          params: [
            ["const char *", "text"],
            ["int", "value", { argFilter: { equals: 1 } }],
          ],
        },
      ),
      prepareCalls: callThroughLfind(target, LONG_TEXT),
    },
    {
      name: "argFilter drops, nativeStackTrace",
      calls: "dropped",
      ...hook({ nativeStackTrace: true }, { params: [["int", "value", { argFilter: { equals: 1 } }]] }),
    },
    { name: "callerFilter matches", calls: "recorded", ...hook(MATCHING, int) },
    { name: "callerFilter drops", calls: "dropped", ...hook(NOT_MATCHING, int) },
    { name: "callerFilter drops, not", calls: "dropped", ...hook(NEGATED, int) },
    { name: "callerFilter drops, all other modules", calls: "dropped", ...hook(MANY_MODULES, int) },
    { name: "callerFilter drops, hook has a return value", calls: "dropped", ...hook(NOT_MATCHING, { ...int, returns: "int" }) },
    { name: "callerFilter drops, nativeStackTrace", calls: "dropped", ...hook({ ...NOT_MATCHING, nativeStackTrace: true }, int) },
  ];
  const inC = cases[1];
  if (Process.codeSigningPolicy === "required") {
    inC.unavailable = "no CModule";
  } else {
    inC.attach = () => {
      emptyListener ??= new CModule("#include <gum/guminterceptor.h>\nvoid on_enter (GumInvocationContext * ic) {}");
      const listener = Interceptor.attach(target, { onEnter: emptyListener.on_enter } as unknown as ScriptInvocationListenerCallbacks);
      return () => listener.detach();
    };
  }
  return cases.map((benchmarkCase) => ({ ...benchmarkCase, name: `native: ${benchmarkCase.name}`, runOnThread: runOnNewThread }));
}
