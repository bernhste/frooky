import { defineHookKind, describeLookupName, HookKindDefinition } from "../shared/hook/hookKind";
import { describeNativeTarget, isNativeHookCollection } from "../shared/inputParsing/inputNativeHookCollection";
import { TargetPlatform } from "../shared/platform";
import { PlatformStackTrace } from "../shared/platformStackTrace";
import { NativeHookManager } from "./hook/nativeHookManager";
import { NativeHookNormalizer } from "./hook/nativeHookNormalizer";

export function nativeHookKind(stackTrace: PlatformStackTrace, platform: TargetPlatform): HookKindDefinition {
  const isAndroid = platform === "android";
  return defineHookKind({
    kind: "native",
    name: "native",
    hooksMethods: false,
    isCollection: isNativeHookCollection,
    supportedSettings: {
      maxStackFrames: true,
      nativeStackTrace: true,
      javaStackTrace: isAndroid,
      callerFilter: true,
      early: isAndroid,
    },
    normalizer: new NativeHookNormalizer(platform),
    createManager: (frookyAgent) => new NativeHookManager(stackTrace, frookyAgent),
    describeTarget: (hook) => describeNativeTarget(hook.module, hook),
    lookupKey: (hook) => hook.module,
    describeLookup: (hook) => `Module ${describeLookupName(hook.module)}`,
  });
}
