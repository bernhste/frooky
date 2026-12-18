import { defineHookKind, describeLookupName, HookKindDefinition } from "../shared/hook/hookKind";
import { describeNativeTarget, isNativeHookCollection, normalizeNativeHook } from "../shared/inputParsing/inputNativeHookCollection";
import { TargetPlatform } from "../shared/platform";
import { PlatformStackTrace } from "../shared/platformStackTrace";
import { finalizeNativeHook, skipBlockedFunction } from "./hook/nativeHookChecks";
import { NativeHookManager, NativeHookManagerOptions } from "./hook/nativeHookManager";

export function nativeHookKind(stackTrace: PlatformStackTrace, platform: TargetPlatform, options?: NativeHookManagerOptions): HookKindDefinition {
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
    normalizeCollection: (collection, { hookSettings, decoderSettings }) =>
      collection.hooks
        .map((hook) => normalizeNativeHook(hook, collection.module, hookSettings, decoderSettings))
        .filter((hook) => !skipBlockedFunction(hook, platform)),
    finalizeHook: (hook) => finalizeNativeHook(hook, platform),
    createManager: (frookyAgent) => new NativeHookManager(stackTrace, frookyAgent, options),
    describeTarget: (hook) => describeNativeTarget(hook.module, hook),
    lookupKey: (hook) => hook.module,
    describeLookup: (hook) => `Module ${describeLookupName(hook.module)}`,
  });
}
