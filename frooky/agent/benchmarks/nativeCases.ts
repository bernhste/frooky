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
    { name: "hook with an int, nativeStackTrace", calls: "recorded", ...hook({ nativeStackTrace: true }, int) },
    { name: "argFilter drops", calls: "dropped", ...hook({}, { params: [["int", "value", { argFilter: { equals: 1 } }]] }) },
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
