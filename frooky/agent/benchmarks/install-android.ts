import Java from "frida-java-bridge";
import { JavaClassResolver } from "../src/android/hook/javaClassResolver";
import { enumerateLoadedClassNames } from "../src/android/javaBridgeWorkarounds";
import { androidPlatform } from "../src/android/platform";
import { compileClassPattern } from "../src/shared/namePattern";
import type { FindTypes, InstallCase, StepCase } from "./installHarness";
import { callBefore, createInstallExports, functionCases } from "./installHarness";
import { ANDROID_FUNCTIONS, JAVA_CLASSES } from "./installTargets";

const toStringOf = (count: number) => JAVA_CLASSES.slice(0, count).map((javaClass) => ({ javaClass, hooks: ["toString"] }));

function findClasses({ javaClass }: Record<string, unknown>, matchesNothing: boolean): ReturnType<FindTypes> {
  const { classNamesOf } = JavaClassResolver.prototype as unknown as { classNamesOf: (loader: Java.Wrapper) => string[] };
  const names = new Set([...enumerateLoadedClassNames(), ...Java.enumerateClassLoadersSync().flatMap((loader) => classNamesOf(loader))]);
  if (matchesNothing) return names.size;
  const pattern = compileClassPattern(javaClass as string);
  return [...names].filter((name) => pattern.test(name)).map((name) => ({ countMembers: () => Java.use(name).class.getDeclaredMethods().length }));
}

function inJava(count: () => number): number {
  let result = 0;
  Java.vm.perform(() => (result = count()));
  return result;
}

const cases: InstallCase[] = [
  ...functionCases(ANDROID_FUNCTIONS),
  { name: "java: 1 method", hookCollections: toStringOf(1) },
  { name: "java: 10 methods of 10 classes", hookCollections: toStringOf(10) },
  { name: "java: 100 methods of 100 classes", hookCollections: toStringOf(100) },

  { name: "native: EVP_* of libcrypto.so", hookCollections: [{ module: "libcrypto.so", hooks: ["EVP_*"] }] },
  { name: "java: * of Intent", hookCollections: [{ javaClass: "android.content.Intent", hooks: ["*"] }] },

  { name: "native: 1 function in lib*.so", hookCollections: [{ module: "lib*.so", hooks: ["JNI_OnLoad"] }] },
  { name: "native: SSL_* in lib*.so", hookCollections: [{ module: "lib*.so", hooks: ["SSL_*"] }] },
  { name: "native: library pattern without a match", hookCollections: [{ module: "libfrookymissing*.so", hooks: ["*"] }], matchesNothing: true },
  { name: "java: 1 method in java.security.*", hookCollections: [{ javaClass: "java.security.*", hooks: ["toString"] }] },
  { name: "java: * in android.security.keystore.*", hookCollections: [{ javaClass: "android.security.keystore.*", hooks: ["*"] }] },
  { name: "java: class pattern without a match", hookCollections: [{ javaClass: "com.example.**", hooks: ["*"] }], matchesNothing: true },
];

const native: StepCase = {
  setup: { module: "libz.so", hooks: ["crc32"] },
  hooks: { module: "lib*.so", hooks: ["SSL_*"] },
  watchLookup(onLookup) {
    callBefore(ApiResolver.prototype, "enumerateMatches", onLookup);
    callBefore(Module.prototype, "enumerateExports", onLookup);
  },
};

const java: StepCase = {
  setup: { javaClass: "java.net.URL", hooks: ["getHost"] },
  hooks: { javaClass: "android.security.keystore.*", hooks: ["*"] },
  watchLookup(onLookup, watch) {
    const resolver = JavaClassResolver.prototype as unknown as { watchNewLoaders: () => void };
    const { watchNewLoaders } = resolver;
    let watching = false;
    // Only once, when the first pattern is looked up.
    resolver.watchNewLoaders = function () {
      watching = true;
      watch.during("setup", () => watchNewLoaders.call(this));
      watching = false;
    };
    callBefore(resolver, "use", () => {
      if (!watching) onLookup();
    });
  },
};

function findTypes(collection: Record<string, unknown>, matchesNothing: boolean): ReturnType<FindTypes> {
  let classes: ReturnType<FindTypes> = [];
  Java.vm.perform(() => {
    const found = findClasses(collection, matchesNothing);
    classes = typeof found === "number" ? found : found.map(({ countMembers }) => ({ countMembers: () => inJava(countMembers) }));
  });
  return classes;
}

rpc.exports = createInstallExports(androidPlatform, cases, findTypes, { native, java });
