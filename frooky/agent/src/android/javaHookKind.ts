import { nativeHookKind } from "../native/nativeHookKind";
import { defineHookKind, HookKindDefinition } from "../shared/hook/hookKind";
import { isJavaHookCollection } from "../shared/inputParsing/inputJavaHookCollection";
import { AndroidStackTrace } from "./androidStackTrace";
import { JavaHookManager } from "./hook/javaHookManager";
import { JavaHookNormalizer } from "./hook/javaHookNormalizer";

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
      early: false,
    },
    normalizer: new JavaHookNormalizer(),
    createManager: (frookyAgent) => new JavaHookManager(AndroidStackTrace, frookyAgent),
    describeTarget: (hook) => `${hook.javaClass}.${hook.method}`,
    lookupKey: (hook) => (hook.classLoader ? `${hook.javaClass}@${hook.classLoader}` : hook.javaClass),
    describeLookup: (hook) => `Java class '${hook.javaClass}'${hook.classLoader ? ` from class loader '${hook.classLoader}'` : ""}`,
  });
}

export function androidHookKinds(): HookKindDefinition[] {
  return [javaHookKind(), nativeHookKind(AndroidStackTrace, "android")];
}
