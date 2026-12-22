import Java from "frida-java-bridge";
import { testCertificate } from "../src/android/decoders/java/security/cert/testCertificate";
import { androidPlatform } from "../src/android/platform";
import type { InputSettings } from "../src/shared/inputParsing/inputSettings";
import type { BenchmarkCase, PrepareCalls, RunOnThread, StressCase } from "./harness";
import { createBenchmarkExports, endToEndCases, runOnNewThread } from "./harness";
import { nativeCases, nativeRequestCases } from "./nativeCases";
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

// Java.scheduleOnMainThread() runs in a function that Frida hooks, where no native hook of it is called.
function runInMessage(looper: Java.Wrapper, className: string): RunOnThread {
  let pending: (() => void) | undefined;
  const Runner = Java.registerClass({
    name: className,
    implements: [Java.use("java.lang.Runnable")],
    methods: {
      run() {
        pending!();
      },
    },
  });
  const runner = Java.retain(Runner.$new());
  const handler = Java.retain(Java.use("android.os.Handler").$new(looper));
  return (fn) =>
    new Promise((resolve, reject) => {
      pending = () => {
        try {
          resolve(fn());
        } catch (e) {
          reject(e);
        }
      };
      Java.vm.perform(() => handler.post(runner));
    });
}

function runOnWorkerThread(): RunOnThread {
  const thread = Java.retain(Java.use("android.os.HandlerThread").$new("benchmark"));
  thread.start();
  return runInMessage(thread.getLooper(), "frooky.benchmark.WorkerThreadRunner");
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
function indexOfElement(element: Java.Wrapper | null): PrepareCalls {
  const point = Java.retain(Java.use(CLASS).$new(1, 2));
  return (count) => {
    const list = listOf(element, count);
    return { call: () => list.indexOf(point), dispose: () => list.$dispose() };
  };
}

function listOf(element: Java.Wrapper | null, count: number): Java.Wrapper {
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

// The values that a Java decoder reads with calls into Java, by the name of their case.
function decodedValues(): [string, Java.Wrapper][] {
  const string = (text: string) => Java.use("java.lang.String").$new(text);
  const integer = (value: number) => Java.use("java.lang.Integer").$new(value);
  const key = (i: number) => `key-${i}`;
  const text = (i: number) => `frooky-value-${i}`;
  const filled = <T extends Java.Wrapper>(value: T, size: number, add: (value: T, i: number) => void): T => {
    for (let i = 0; i < size; i++) add(value, i);
    return value;
  };
  const map = (size: number, valueOf: (i: number) => Java.Wrapper) =>
    filled(Java.use("java.util.HashMap").$new(), size, (target, i) => target.put(string(key(i)), valueOf(i)));
  const list = (size: number, valueOf: (i: number) => Java.Wrapper) =>
    filled(Java.use("java.util.ArrayList").$new(), size, (target, i) => target.add(valueOf(i)));
  const nestedList = (size: number, levels: number): Java.Wrapper =>
    list(size, (i) => (levels === 1 ? string(text(i)) : nestedList(size, levels - 1)));
  const bundle = (size: number) => filled(Java.use("android.os.Bundle").$new(), size, (target, i) => target.putString(key(i), text(i)));
  const contentValues = (size: number) =>
    filled(Java.use("android.content.ContentValues").$new(), size, (target, i) =>
      target.put.overload("java.lang.String", "java.lang.String").call(target, key(i), text(i)),
    );
  const bytes = (size: number, byteAt: (i: number) => number) => {
    const array = Java.array(
      "byte",
      Array.from({ length: size }, (_, i) => byteAt(i)),
    );
    return Java.cast((array as unknown as { $h: NativePointer }).$h, Java.use("java.lang.Object"));
  };
  const letter = () => 0x78;
  const binary = (i: number) => ((i * 37) % 256) - 128;
  const arrays = Java.use("java.lang.reflect.Array");
  const stringArray = (size: number) =>
    filled(arrays.newInstance.overload("java.lang.Class", "int").call(arrays, Java.use("java.lang.String").class, size), size, (target, i) =>
      arrays.set(target, i, string(text(i))),
    );
  const byteBuffer = (size: number) => Java.use("java.nio.ByteBuffer").allocate(size);
  const intent = (extras: number) => {
    const value = Java.use("android.content.Intent").$new("android.intent.action.VIEW");
    value.setPackage("org.example.app");
    value.addFlags(0x10000000);
    if (extras > 0) value.putExtras.overload("android.os.Bundle").call(value, bundle(extras));
    return value;
  };
  const secretKey = (algorithm: string) => Java.use("javax.crypto.spec.SecretKeySpec").$new(Java.array("byte", Array(32).fill(1)), algorithm);
  const cipher = Java.use("javax.crypto.Cipher").getInstance("AES/CBC/PKCS5Padding");
  cipher.init(1, secretKey("AES"));
  const mac = Java.use("javax.crypto.Mac").getInstance("HmacSHA256");
  mac.init(secretKey("HmacSHA256"));
  const keyPair = Java.use("java.security.KeyPairGenerator").getInstance("EC").generateKeyPair();
  const signature = Java.use("java.security.Signature").getInstance("SHA256withECDSA");
  signature.initSign(keyPair.getPrivate());
  const location = Java.use("android.location.Location").$new("gps");
  location.setLatitude(47.4);
  location.setLongitude(8.5);
  const sizes = [1, 10, 100];
  const bySize = (name: (size: number) => string, create: (size: number) => Java.Wrapper): [string, Java.Wrapper][] =>
    sizes.map((size) => [name(size), create(size)]);
  return [
    ...bySize(
      (size) => `a HashMap of ${size} strings`,
      (size) => map(size, (i) => string(text(i))),
    ),
    ["a HashMap of 100 integers", map(100, integer)],
    ...bySize(
      (size) => `an ArrayList of ${size} strings`,
      (size) => list(size, (i) => string(text(i))),
    ),
    ["an ArrayList of 100 integers", list(100, integer)],
    ...[2, 3].map((levels): [string, Java.Wrapper] => [`ArrayLists of 10 elements, ${levels} levels`, nestedList(10, levels)]),
    ...[5, 10].map((levels): [string, Java.Wrapper] => [`ArrayLists of 1 element, ${levels} levels`, nestedList(1, levels)]),
    ...bySize((size) => `a String[] of ${size}`, stringArray),
    ...bySize((size) => `a Bundle of ${size} strings`, bundle),
    ...bySize((size) => `ContentValues of ${size} strings`, contentValues),
    ["an Intent without extras", intent(0)],
    ["an Intent with 10 extras", intent(10)],
    ["a byte[] of 16 letters", bytes(16, letter)],
    ["a byte[] of 1000 letters", bytes(1000, letter)],
    ["a byte[] of 1000 binary bytes", bytes(1000, binary)],
    ["a ByteBuffer of 16 bytes", byteBuffer(16)],
    ["a ByteBuffer of 1000 bytes", byteBuffer(1000)],
    ["an enum constant", Java.use("java.lang.Thread$State").RUNNABLE.value],
    ["an AES key", secretKey("AES")],
    ["a public key", keyPair.getPublic()],
    ["a Cipher", cipher],
    ["a Mac", mac],
    ["a Signature", signature],
    ["a MessageDigest", Java.use("java.security.MessageDigest").getInstance("SHA-256")],
    ["an X509Certificate", testCertificate()],
    ["a ClipData", Java.use("android.content.ClipData").newPlainText(string("label"), string("frooky-secret-42"))],
    ["a Location", location],
    ["an IvParameterSpec", Java.use("javax.crypto.spec.IvParameterSpec").$new(Java.array("byte", Array(16).fill(1)))],
    ["a KeyGenParameterSpec", Java.use("android.security.keystore.KeyGenParameterSpec$Builder").$new("key", 3).build()],
    ["a WebResourceResponse", Java.use("android.webkit.WebResourceResponse").$new("text/html", "utf-8", null)],
  ];
}

const INT_CLASS = "java.util.Arrays$ArrayList";

// AbstractList.equals() calls `get(index)` of the list that Arrays.asList() returns for each index.
function getEachCopy(count: number): ReturnType<PrepareCalls> {
  const list = listOf(Java.use("java.lang.Object").$new(), count);
  const copies = Java.retain(Java.use("java.util.Arrays").asList(list.toArray()));
  return {
    call: () => copies.equals(list),
    dispose() {
      copies.$dispose();
      list.$dispose();
    },
  };
}

const BENCHMARK_CLASS = "org.owasp.mastestapp.Benchmark";

function javaEndToEndCases(runOnThread: RunOnThread): BenchmarkCase[] {
  const benchmark = Java.use(BENCHMARK_CLASS);
  const intent = Java.retain(Java.use("android.content.Intent").$new("android.intent.action.VIEW"));
  const buffer = Java.array("byte", Array(16).fill(1));
  // Initializes the class, which loads its library.
  benchmark.callReceive(42, intent, buffer, 0);
  const number = (settings: object = {}) => ["int", "number", settings];
  const others = [
    ["android.content.Intent", "intent"],
    ["byte[]", "buffer", { direction: "inout" }],
  ];
  // Every call matches.
  const argFilter = { min: 0 };
  return endToEndCases(
    "java",
    {
      prepareCalls: (count) => ({ call: () => benchmark.callReceive(42, intent, buffer, count) }),
      runOnThread,
      attach() {
        benchmark.receive.implementation = (...args: unknown[]) => benchmark.receive(...args);
        return () => (benchmark.receive.implementation = null);
      },
    },
    (settings, declaration) => ({ hookCollections: [{ javaClass: BENCHMARK_CLASS, hooks: [{ method: "receive", settings, ...declaration }] }] }),
    [
      { name: "simple hook", decodes: { params: [], returns: false } },
      { name: "simple decoder", decodes: { params: [0], returns: false } },
      { name: "complex decoder", decodes: { params: [0, 1], returns: false } },
      { name: "return value", decodes: { params: [0, 1], returns: true } },
      { name: "inout", declaration: { params: [number(), ...others] }, decodes: { params: [0, 1, 2], returns: true } },
      { name: "javaStackTrace", settings: { javaStackTrace: true } },
      { name: "argFilter", declaration: { params: [number({ argFilter }), ...others] } },
      { name: "callerFilter", settings: { callerFilter: { equals: `${BENCHMARK_CLASS}.callReceive` } } },
      { name: "set", declaration: { params: [number({ argFilter, set: 43 }), ...others] } },
    ],
  );
}

// More than a stack trace reads.
const DEPTH = 24;

function nativeRequestCasesOfApp(runOnThread: RunOnThread): BenchmarkCase[] {
  const module = Process.getModuleByName("libbenchmark.so");
  // Android's runtime uses signals itself, e.g. to pause a thread for the garbage collector, and Frida would take them for crashes.
  const callRequest = new NativeFunction(module.getExportByName("call_receive_request"), "int", ["int", "int", "pointer", "pointer", "int"], {
    exceptions: "propagate",
  });
  return nativeRequestCases({
    address: module.getExportByName("receive_request"),
    caller: module.name,
    prepareCalls: (number, address, buffer) => (count) => ({ call: () => callRequest(DEPTH, number, address, buffer, count) }),
    runOnThread,
    runOnMainThread: runInMessage(Java.use("android.os.Looper").getMainLooper(), "frooky.benchmark.MainThreadRunner"),
    hasJavaStack: true,
  });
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
  const argFilter = (equals: string) => ({ params: [["java.lang.Object", { argFilter: { equals } }]] });
  const otherText = argFilter("y");
  return (
    [
      { name: "not hooked", calls: "notHooked", measuresSeries: true, prepareCalls },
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
      { name: "hook with a string of 16 characters", calls: "recorded", measuresSeries: true, prepareCalls, ...hook() },
      ...[10, 100, 1000].map((length) => ({
        name: `hook with a string of ${length} characters`,
        calls: "recorded",
        prepareCalls: indexOfElement(string(length)),
        ...hook(),
      })),
      ...decodedValues().map(([name, value]) => ({
        name: `hook with ${name}`,
        calls: "recorded",
        prepareCalls: indexOfElement(Java.retain(value)),
        ...hook(),
      })),
      ...(
        [
          ["an int", {}],
          ["an int as hex", { decoder: "hex" }],
          ["a constant of the hook file", { decoder: { constant: Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`CONSTANT_${i}`, i])) } }],
          ["a constant of a class", { decoder: { constant: { class: "android.view.KeyEvent", fields: "KEYCODE_*" } } }],
          ["a bitmask of the hook file", { decoder: { bitmask: Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`FLAG_${i}`, 2 ** i])) } }],
          ["a bitmask of a class", { decoder: { bitmask: { class: "android.content.Intent", fields: "FLAG_*" } } }],
        ] as const
      ).map(([name, decoderSettings]) => ({
        name: `hook with ${name}`,
        calls: "recorded",
        prepareCalls: (count: number) => getEachCopy(count),
        config: { hookCollections: [{ javaClass: INT_CLASS, hooks: [{ method: "get", params: [["int", "index", decoderSettings]] }] }] },
      })),
      {
        name: "hook with the getters of a Currency",
        calls: "recorded",
        prepareCalls: indexOfElement(Java.retain(Java.use("java.util.Currency").getInstance("CHF"))),
        ...hook({}, { params: [["java.lang.Object", "value", { decoder: "getters" }]] }),
      },
      { name: "hook, javaStackTrace", calls: "recorded", prepareCalls, ...hook({ javaStackTrace: true }) },
      { name: "hook, deep stack", calls: "recorded", prepareCalls: callDeep, ...hook() },
      ...[5, 16].map((maxStackFrames) => ({
        name: `hook, javaStackTrace, deep stack, ${maxStackFrames} frames`,
        calls: "recorded",
        prepareCalls: callDeep,
        ...hook({ javaStackTrace: true, maxStackFrames }),
      })),
      { name: "argFilter matches", calls: "recorded", measuresSeries: true, prepareCalls, ...hook({}, argFilter("x".repeat(16))) },
      { name: "argFilter drops", calls: "dropped", measuresSeries: true, prepareCalls, ...hook({}, otherText) },
      { name: "argFilter drops, javaStackTrace", calls: "dropped", prepareCalls, ...hook({ javaStackTrace: true }, otherText) },
      { name: "argFilter drops, callerFilter matches", calls: "dropped", prepareCalls, ...hook(matching, otherText) },
      {
        name: "argFilter drops, callerFilter matches, deep stack",
        calls: "dropped",
        prepareCalls: callDeep,
        ...hook(matching, otherText),
      },
      { name: "callerFilter matches", calls: "recorded", measuresSeries: true, prepareCalls, ...hook(matching) },
      { name: "callerFilter drops", calls: "dropped", measuresSeries: true, prepareCalls, ...hook(notMatching) },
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
    // Only Java.perform() finds the classes of the app.
    Java.perform(() => {
      const runOnThread = runOnWorkerThread();
      java = [...javaEndToEndCases(runOnThread), ...nativeRequestCasesOfApp(runOnThread), ...javaCases()];
    });
    return [...nativeCases(module, address), ...java];
  },
  () => {
    let java: StressCase[] = [];
    Java.vm.perform(() => (java = javaStressCases(runOnAttachedThread)));
    return [...java, ...libcStressCases()];
  },
);
