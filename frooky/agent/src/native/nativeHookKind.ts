import { Platform } from "../shared/frookyMetadata";
import { defineHookKind, describeLookupName, HookKindDefinition } from "../shared/hook/hookKind";
import { describeNativeTarget, isNativeHookCollection } from "../shared/inputParsing/inputNativeHookCollection";
import { PlatformStackTrace } from "../shared/platformStackTrace";
import { NativeHookManager } from "./hook/nativeHookManager";
import { NativeHookNormalizer } from "./hook/nativeHookNormalizer";

export function nativeHookKind(stackTrace: PlatformStackTrace, platform: Platform): HookKindDefinition {
  const isAndroid = platform === "Android";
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
    normalizer: new NativeHookNormalizer(isAndroid ? "linux" : "darwin"),
    createManager: (frookyAgent) => new NativeHookManager(stackTrace, frookyAgent),
    describeTarget: (hook) => describeNativeTarget(hook.module, hook),
    lookupKey: (hook) => hook.module,
    describeLookup: (hook) => `Module ${describeLookupName(hook.module)}`,
  });
}
