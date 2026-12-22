import { nativeHookKind } from "../native/nativeHookKind";
import type { HookKindDefinition } from "../shared/hook/hookKind";
import { defineHookKind } from "../shared/hook/hookKind";
import { isJavaHookCollection, normalizeJavaHook } from "../shared/inputParsing/inputJavaHookCollection";
import { KNOWN_FUNCTIONS } from "./androidKnownFunctions";
import { AndroidNativeDecoderResolver } from "./androidNativeDecoderResolver";
import { AndroidStackTrace } from "./androidStackTrace";
import { filterBlockedMethods } from "./hook/javaBlockedMethods";
import { JavaHookManager } from "./hook/javaHookManager";
import { javaReference } from "./javaReference";
import { logTypeName } from "../shared/logTypeName";

export function javaHookKind(): HookKindDefinition {
  return defineHookKind({
    kind: "java",
    name: "Java",
    hooksMethods: true,
    isCollection: isJavaHookCollection,
    supportedSettings: {
      maxStackFrames: true,
      nativeStackTrace: false,
      javaStackTrace: true,
      callerFilter: true,
      installEarly: false,
    },
    normalizeCollection: (collection, settings) =>
      collection.hooks
        .map((hook) => normalizeJavaHook(collection.javaClass, hook, settings, collection.classLoader))
        .map(filterBlockedMethods)
        .filter((hook) => hook !== null),
    createManager: (frookyAgent) => new JavaHookManager(AndroidStackTrace, frookyAgent),
    describeTarget: (hook) => `${logTypeName(hook.javaClass)}.${hook.method}`,
    lookupKey: (hook) => (hook.classLoader ? `${hook.javaClass}@${hook.classLoader}` : hook.javaClass),
    describeLookup: (hook) =>
      `Java class '${logTypeName(hook.javaClass)}'${hook.classLoader ? ` from class loader '${logTypeName(hook.classLoader)}'` : ""}`,
  });
}

export function androidHookKinds(): HookKindDefinition[] {
  return [
    javaHookKind(),
    nativeHookKind(AndroidStackTrace, "android", {
      knownLibraries: KNOWN_FUNCTIONS,
      decoderResolver: AndroidNativeDecoderResolver,
      buildJavaReference: javaReference,
    }),
  ];
}
