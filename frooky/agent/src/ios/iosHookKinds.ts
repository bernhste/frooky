import { nativeHookKind } from "../native/nativeHookKind";
import { defineHookKind, describeLookupName, HookKindDefinition } from "../shared/hook/hookKind";
import { describeObjcTarget, isObjcHookCollection } from "../shared/inputParsing/inputObjcHookCollection";
import { describeSwiftTarget, isSwiftHookCollection } from "../shared/inputParsing/inputSwiftHookCollection";
import { IosStackTrace } from "./iosStackTrace";
import { ObjcHookManager } from "./objc/hook/objcHookManager";
import { ObjcHookNormalizer } from "./objc/hook/objcHookNormalizer";
import { SwiftHookManager } from "./swift/hook/swiftHookManager";
import { SwiftHookNormalizer } from "./swift/hook/swiftHookNormalizer";

const IOS_SUPPORTED_SETTINGS = {
  maxStackFrames: true,
  nativeStackTrace: true,
  javaStackTrace: false,
  callerFilter: true,
  early: false,
} as const;

export function iosHookKinds(): HookKindDefinition[] {
  return [
    defineHookKind({
      kind: "objc",
      name: "Objective-C",
      hooksMethods: true,
      isCollection: isObjcHookCollection,
      supportedSettings: IOS_SUPPORTED_SETTINGS,
      normalizer: new ObjcHookNormalizer(),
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
      normalizer: new SwiftHookNormalizer(),
      createManager: (frookyAgent) => new SwiftHookManager(IosStackTrace, frookyAgent),
      describeTarget: (hook) => describeSwiftTarget(hook.swiftType, hook.method),
      lookupKey: (hook) => hook.swiftType,
      describeLookup: (hook) => `Swift ${hook.swiftKind} ${describeLookupName(hook.swiftType)}`,
    }),
    nativeHookKind(IosStackTrace, "ios"),
  ];
}

export const IOS_NOT_AVAILABLE =
  "[!] The agent is not run on an iOS device: the Objective-C runtime is not available. Make sure to run this version of the frooky agent on iOS.";
