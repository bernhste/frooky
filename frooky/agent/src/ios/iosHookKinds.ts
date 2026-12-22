import { nativeHookKind } from "../native/nativeHookKind";
import type { HookKindDefinition } from "../shared/hook/hookKind";
import { defineHookKind, describeLookupName } from "../shared/hook/hookKind";
import { describeObjcTarget, isObjcHookCollection, normalizeObjcHook } from "../shared/inputParsing/inputObjcHookCollection";
import { describeSwiftTarget, isSwiftHookCollection, normalizeSwiftHook, swiftTypeOf } from "../shared/inputParsing/inputSwiftHookCollection";
import { KNOWN_FUNCTIONS } from "./iosKnownFunctions";
import { IosNativeDecoderResolver, isIosPointerType } from "./iosNativeDecoderResolver";
import { IosStackTrace } from "./iosStackTrace";
import { ObjcHookManager } from "./objc/hook/objcHookManager";
import { enumCType } from "./objc/objcTypes";
import { SwiftHookManager } from "./swift/hook/swiftHookManager";

const IOS_SUPPORTED_SETTINGS = {
  maxStackFrames: true,
  nativeStackTrace: true,
  javaStackTrace: false,
  callerFilter: true,
  installEarly: false,
} as const;

export function iosHookKinds(): HookKindDefinition[] {
  return [
    defineHookKind({
      kind: "objc",
      name: "Objective-C",
      hooksMethods: true,
      isCollection: isObjcHookCollection,
      supportedSettings: IOS_SUPPORTED_SETTINGS,
      normalizeCollection: (collection, settings) =>
        collection.hooks.map((hook) => normalizeObjcHook(collection.objcClass, hook, settings, collection.includeSubclasses)),
      createManager: (frookyAgent) => new ObjcHookManager(IosStackTrace, frookyAgent),
      describeTarget: (hook) => describeObjcTarget(hook.objcClass, hook.method),
      lookupKey: (hook) => hook.objcClass,
      describeLookup: (hook) => `Objective-C class ${describeLookupName(hook.objcClass)}`,
    }),
    defineHookKind({
      kind: "swift",
      name: "Swift",
      hooksMethods: true,
      isCollection: isSwiftHookCollection,
      supportedSettings: IOS_SUPPORTED_SETTINGS,
      normalizeCollection: (collection, settings) => {
        const swiftType = swiftTypeOf(collection);
        return collection.hooks.map((hook) => normalizeSwiftHook(swiftType, hook, settings));
      },
      createManager: (frookyAgent) => new SwiftHookManager(IosStackTrace, frookyAgent),
      describeTarget: (hook) => describeSwiftTarget(hook.swiftType, hook.method),
      lookupKey: (hook) => hook.swiftType,
      describeLookup: (hook) => `Swift ${hook.swiftKind} ${describeLookupName(hook.swiftType)}`,
    }),
    nativeHookKind(IosStackTrace, "ios", {
      knownLibraries: KNOWN_FUNCTIONS,
      decoderResolver: IosNativeDecoderResolver,
      isPlatformType: isIosPointerType,
      platformCType: enumCType,
    }),
  ];
}

export const IOS_NOT_AVAILABLE =
  "[!] The agent is not run on an iOS device: the Objective-C runtime is not available. Make sure to run this version of the frooky agent on iOS.";
