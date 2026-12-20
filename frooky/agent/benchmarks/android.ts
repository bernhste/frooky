import Java from "frida-java-bridge";
import { testCertificate, testCertificateDer } from "../src/android/decoders/java/security/cert/testCertificate";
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
    [
      "a package Signature",
      Java.use("android.content.pm.Signature").$new.overload("[B").call(Java.use("android.content.pm.Signature"), testCertificateDer()),
    ],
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

function javaCases(): BenchmarkCase[] {
  const string = (length: number) => Java.retain(Java.use("java.lang.String").$new("x".repeat(length)));
  const prepareCalls = indexOfElement(string(16));
  const callDeep = equalsOfNestedLists(15);
  const hook = (settings: InputSettings = {}, declaration: object = {}) => ({
    config: { hookCollections: [{ javaClass: CLASS, hooks: [{ method: "equals", settings, ...declaration }] }] },
  });
  const matching = { callerFilter: { startsWith: "java.util.ArrayList." } };
  const notMatching = { callerFilter: { startsWith: "com.example." } };
  const otherText = { params: [["java.lang.Object", { argFilter: { equals: "y" } }]] };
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
        prepareCalls: getEachCopy,
        config: { hookCollections: [{ javaClass: INT_CLASS, hooks: [{ method: "get", params: [["int", "index", decoderSettings]] }] }] },
      })),
      { name: "hook, javaStackTrace", calls: "recorded", prepareCalls, ...hook({ javaStackTrace: true }) },
      { name: "hook, deep stack", calls: "recorded", prepareCalls: callDeep, ...hook() },
      { name: "hook, javaStackTrace, deep stack", calls: "recorded", prepareCalls: callDeep, ...hook({ javaStackTrace: true }) },
      { name: "argFilter drops", calls: "dropped", prepareCalls, ...hook({}, otherText) },
      { name: "argFilter drops, javaStackTrace", calls: "dropped", prepareCalls, ...hook({ javaStackTrace: true }, otherText) },
      { name: "argFilter drops, callerFilter matches", calls: "dropped", prepareCalls, ...hook(matching, otherText) },
      {
        name: "argFilter drops, callerFilter matches, deep stack",
        calls: "dropped",
        prepareCalls: callDeep,
        ...hook(matching, otherText),
      },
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
