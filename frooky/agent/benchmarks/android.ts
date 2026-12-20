import Java from "frida-java-bridge";
import { androidPlatform } from "../src/android/platform";
import { InputSettings } from "../src/shared/inputParsing/inputSettings";
import { BenchmarkCase, createBenchmarkExports, PrepareCalls, runOnNewThread, StressCase } from "./harness";
import { nativeCases } from "./nativeCases";
import { javaStressCases, libcStressCases } from "./stressCases";

const LIBRARY = "libreceiveString.so";

function nativeTarget(): { module: Module; address: NativePointer } {
  const module = Process.getModuleByName(LIBRARY);
  return { module, address: module.getExportByName("receive_cstring") };
}

function runOnMainThread<T>(fn: () => T): Promise<T> {
  return new Promise((resolve, reject) =>
    Java.scheduleOnMainThread(() => {
      try {
        resolve(fn());
      } catch (e) {
        reject(e);
      }
    }),
  );
}

function runOnAttachedThread<T>(fn: () => T): Promise<T> {
  return runOnNewThread(() => {
    let result: T;
    Java.vm.perform(() => (result = fn()));
    return result!;
  });
}

const CLASS = "android.graphics.Point";

// ArrayList.indexOf() calls `point.equals(element)` for each element, here until the end, as no element is a Point.
function indexOfElement(element: Java.Wrapper): PrepareCalls {
  const point = Java.retain(Java.use(CLASS).$new(1, 2));
  return (count) => {
    const list = listOf(element, count);
    return { call: () => list.indexOf(point), dispose: () => list.$dispose() };
  };
}

function listOf(element: Java.Wrapper, count: number): Java.Wrapper {
  return Java.retain(Java.use("java.util.ArrayList").$new(Java.use("java.util.Collections").nCopies(count, element)));
}

// ArrayList.equals() of lists nested `depth` times adds about three frames per level.
function equalsOfNestedLists(depth: number): PrepareCalls {
  const nested = (count: number) => {
    let list = listOf(Java.use(CLASS).$new(1, 2), count);
    for (let level = 0; level < depth; level++) list = listOf(list, 1);
    return list;
  };
  return (count) => {
    const [first, second] = [nested(count), nested(count)];
    return {
      call: () => first.equals(second),
      dispose() {
        first.$dispose();
        second.$dispose();
      },
    };
  };
}

function javaCases(): BenchmarkCase[] {
  const string = (length: number) => Java.retain(Java.use("java.lang.String").$new("x".repeat(length)));
  const prepareCalls = indexOfElement(string(16));
  const callDeep = equalsOfNestedLists(15);
  const hook = (settings: InputSettings = {}, declaration: object = {}) => ({
    config: { hookCollections: [{ javaClass: CLASS, hooks: [{ method: "equals", settings, ...declaration }] }] },
  });
  const matching = { callerFilter: { startsWith: "java.util.ArrayList." } };
  const notMatching = { callerFilter: { startsWith: "com.example." } };
  return (
    [
      { name: "not hooked", calls: "notHooked", prepareCalls },
      {
        name: "Frida only: calls the method",
        calls: "notHooked",
        prepareCalls,
        attach() {
          const equals = Java.use(CLASS).equals.overload("java.lang.Object");
          equals.implementation = function (this: Java.Wrapper, other: Java.Wrapper) {
            return equals.call(this, other);
          };
          return () => (equals.implementation = null);
        },
      },
      { name: "hook with a string of 16 characters", calls: "recorded", prepareCalls, ...hook() },
      { name: "hook, events sent to the host", calls: "recorded", sendsEvents: true, prepareCalls, ...hook() },
      { name: "hook with a string of 1000 characters", calls: "recorded", prepareCalls: indexOfElement(string(1000)), ...hook() },
      { name: "hook, javaStackTrace", calls: "recorded", prepareCalls, ...hook({ javaStackTrace: true }) },
      { name: "hook, deep stack", calls: "recorded", prepareCalls: callDeep, ...hook() },
      { name: "hook, javaStackTrace, deep stack", calls: "recorded", prepareCalls: callDeep, ...hook({ javaStackTrace: true }) },
      { name: "argFilter drops", calls: "dropped", prepareCalls, ...hook({}, { params: [["java.lang.Object", { argFilter: { equals: "y" } }]] }) },
      { name: "callerFilter matches the direct caller", calls: "recorded", prepareCalls, ...hook(matching) },
      { name: "callerFilter drops", calls: "dropped", prepareCalls, ...hook(notMatching) },
      { name: "callerFilter drops, deep stack", calls: "dropped", prepareCalls: callDeep, ...hook(notMatching) },
    ] as BenchmarkCase[]
  ).map((benchmarkCase) => ({
    ...benchmarkCase,
    name: `java: ${benchmarkCase.name}`,
    runOnThread: runOnMainThread,
    runOnOwnThread: runOnAttachedThread,
  }));
}

rpc.exports = createBenchmarkExports(
  androidPlatform,
  () => {
    const { module, address } = nativeTarget();
    let java: BenchmarkCase[] = [];
    Java.vm.perform(() => (java = javaCases()));
    return [...nativeCases(module, address), ...java];
  },
  () => {
    let java: StressCase[] = [];
    Java.vm.perform(() => (java = javaStressCases(runOnAttachedThread)));
    return [...java, ...libcStressCases()];
  },
);
