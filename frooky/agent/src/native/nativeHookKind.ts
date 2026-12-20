import { defineHookKind, describeLookupName, HookKindDefinition } from "../shared/hook/hookKind";
import { describeNativeTarget, isNativeHookCollection, normalizeNativeHook } from "../shared/inputParsing/inputNativeHookCollection";
import { TargetPlatform } from "../shared/platform";
import { PlatformStackTrace } from "../shared/platformStackTrace";
import { finalizeNativeHook, skipBlockedFunction } from "./hook/nativeHookChecks";
import { NativeHookManager, NativeHookManagerOptions } from "./hook/nativeHookManager";
import { applyTypeDefinitions, PlatformCType, skipHooksWithUnknownTypes } from "./nativeTypes";

export type NativeHookKindOptions = NativeHookManagerOptions & {
  // Types passed by value that only this platform has, e.g. `CFStringRef`.
  isPlatformType?: (type: string) => boolean;
  platformCType?: PlatformCType;
};

export function nativeHookKind(stackTrace: PlatformStackTrace, platform: TargetPlatform, options?: NativeHookKindOptions): HookKindDefinition {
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
      installEarly: isAndroid,
    },
    normalizeCollection: ({ module, hooks }, settings, types) => {
      const declarations = hooks
        .map((hook) => normalizeNativeHook(hook, module, settings))
        .filter((hook) => !skipBlockedFunction(hook, platform))
        .map((hook) => applyTypeDefinitions(hook, types, options?.platformCType));
      return skipHooksWithUnknownTypes(declarations, module, options?.isPlatformType);
    },
    finalizeHook: (hook) => finalizeNativeHook(hook, platform),
    createManager: (frookyAgent) => new NativeHookManager(stackTrace, frookyAgent, options),
    describeTarget: (hook) => describeNativeTarget(hook.module, hook),
    lookupKey: (hook) => hook.module,
    describeLookup: (hook) => `Module ${describeLookupName(hook.module)}`,
  });
}
