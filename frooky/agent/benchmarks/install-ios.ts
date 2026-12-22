import type ObjC from "frida-objc-bridge";
import { loadedClassesMatching, ObjcHookManager } from "../src/ios/objc/hook/objcHookManager";
import { SwiftHookManager } from "../src/ios/swift/hook/swiftHookManager";
import { loadedObjcClassNames } from "../src/ios/objc/objcClasses";
import { loadedSubclasses } from "../src/ios/objc/objcSubclasses";
import { iosPlatform } from "../src/ios/platform";
import { findTypeMethods } from "../src/ios/swift/swiftMethodSymbols";
import { findSwiftTypes } from "../src/ios/swift/swiftRuntimeTypes";
import { compileNamePattern } from "../src/shared/namePattern";
import type { FindTypes, InstallCase } from "./installHarness";
import { callBefore, createInstallExports, functionCases } from "./installHarness";
import { IOS_FUNCTIONS, OBJC_CLASSES, SWIFT_TYPES } from "./installTargets";

const descriptionOf = (count: number) => OBJC_CLASSES.slice(0, count).map((objcClass) => ({ objcClass, hooks: ["-description"] }));
const hashOf = (count: number) => SWIFT_TYPES.slice(0, count).map((type) => ({ swiftStruct: `Foundation.${type}`, hooks: ["hash(into:)"] }));

function findTypes({ objcClass, includeSubclasses, swiftStruct }: Record<string, unknown>, matchesNothing: boolean): ReturnType<FindTypes> {
  if (swiftStruct) {
    const types = findSwiftTypes("struct", matchesNothing ? "*" : (swiftStruct as string));
    if (matchesNothing) return types.size;
    return [...types.values()].map(({ module, qualifiedName }) => ({ countMembers: () => findTypeMethods(module, qualifiedName).length }));
  }
  if (matchesNothing) return loadedObjcClassNames().length;
  const classes = loadedClassesMatching(compileNamePattern(objcClass as string));
  if (includeSubclasses) for (const base of [...classes.values()]) for (const [name, subclass] of loadedSubclasses(base)) classes.set(name, subclass);
  return [...classes.values()].map((objcClass: ObjC.Object) => ({ countMembers: () => objcClass.$ownMethods.length }));
}

const cases: InstallCase[] = [
  ...functionCases(IOS_FUNCTIONS),
  { name: "objc: 1 method", hookCollections: descriptionOf(1) },
  { name: "objc: 10 methods of 10 classes", hookCollections: descriptionOf(10) },
  { name: "objc: 100 methods of 100 classes", hookCollections: descriptionOf(100) },
  { name: "swift: 1 method", hookCollections: hashOf(1) },
  { name: "swift: 10 methods of 10 types", hookCollections: hashOf(10) },
  { name: "swift: 100 methods of 100 types", hookCollections: hashOf(100) },

  { name: "native: CC* of libcommonCrypto.dylib", hookCollections: [{ module: "libcommonCrypto.dylib", hooks: ["CC*"] }] },
  { name: "objc: -* of NSURL", hookCollections: [{ objcClass: "NSURL", hooks: ["-*"] }] },
  { name: "swift: * of Foundation.URL", hookCollections: [{ swiftStruct: "Foundation.URL", hooks: ["*"] }] },

  { name: "native: 1 function in lib*.dylib", hookCollections: [{ module: "lib*.dylib", hooks: ["CC_SHA256"] }] },
  { name: "native: library pattern without a match", hookCollections: [{ module: "libfrookymissing*.dylib", hooks: ["*"] }], matchesNothing: true },
  { name: "objc: 1 method in NSURL*", hookCollections: [{ objcClass: "NSURL*", hooks: ["-description"] }] },
  { name: "objc: -init* in NSURL*", hookCollections: [{ objcClass: "NSURL*", hooks: ["-init*"] }] },
  { name: "objc: class pattern without a match", hookCollections: [{ objcClass: "FrookyMissing*", hooks: ["-*"] }], matchesNothing: true },
  {
    name: "objc: 1 method of NSData and its subclasses",
    hookCollections: [{ objcClass: "NSData", includeSubclasses: true, hooks: ["-writeToFile:atomically:"] }],
  },
  { name: "swift: 1 method in Foundation.URL*", hookCollections: [{ swiftStruct: "Foundation.URL*", hooks: ["hash(into:)"] }] },
  { name: "swift: * in Foundation.URL*", hookCollections: [{ swiftStruct: "Foundation.URL*", hooks: ["*"] }] },
  {
    name: "swift: type pattern without a match",
    hookCollections: [{ swiftStruct: "Foundation.FrookyMissing*", hooks: ["*"] }],
    matchesNothing: true,
  },
];

const setup = { module: "libz.1.dylib", hooks: ["crc32"] };

rpc.exports = createInstallExports(iosPlatform, cases, findTypes, {
  native: {
    setup,
    hooks: { module: "lib*.dylib", hooks: ["CC*"] },
    watchLookup(onLookup) {
      callBefore(ApiResolver.prototype, "enumerateMatches", onLookup);
      callBefore(Module.prototype, "enumerateExports", onLookup);
    },
  },
  objc: {
    setup,
    hooks: { objcClass: "NSURL*", hooks: ["-init*"] },
    watchLookup: (onLookup) => callBefore(ObjcHookManager.prototype, "resolveMethods", onLookup),
  },
  swift: {
    setup,
    hooks: { swiftStruct: "Foundation.IntegerFormatStyle*", hooks: ["*"] },
    watchLookup: (onLookup) => callBefore(SwiftHookManager.prototype, "resolveMethods", onLookup),
  },
});
