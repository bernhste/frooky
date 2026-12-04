import { PlatformHookKind } from "../FrookyAgent";
import { IosStackTrace } from "./iosStackTrace";
import { ObjcHookManager } from "./objc/hook/objcHookManager";
import { ObjcHookNormalizer } from "./objc/hook/objcHookNormalizer";
import { SwiftHookManager } from "./swift/hook/swiftHookManager";
import { SwiftHookNormalizer } from "./swift/hook/swiftHookNormalizer";

// Objective-C and Swift hooks
export function iosHookKinds(): PlatformHookKind[] {
  return [
    {
      kind: "objc",
      label: "Objective-C hook",
      normalizer: new ObjcHookNormalizer(),
      createManager: (frookyAgent) => new ObjcHookManager(IosStackTrace, frookyAgent),
    },
    {
      kind: "swift",
      label: "Swift hook",
      normalizer: new SwiftHookNormalizer(),
      createManager: (frookyAgent) => new SwiftHookManager(IosStackTrace, frookyAgent),
    },
  ];
}

export const IOS_NOT_AVAILABLE =
  "[!] The agent is not run on an iOS device: the Objective-C runtime is not available. Make sure to run this version of the frooky agent on iOS.";
