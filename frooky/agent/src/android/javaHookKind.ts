import { nativeHookKind } from "../native/nativeHookKind";
import { defineHookKind, HookKindDefinition } from "../shared/hook/hookKind";
import { isJavaHookCollection } from "../shared/inputParsing/inputJavaHookCollection";
import { AndroidStackTrace } from "./androidStackTrace";
import { AndroidHookManager } from "./hook/androidHookManager";
import { AndroidHookNormalizer } from "./hook/androidHookNormalizer";
import { TargetReady } from "./targetReady";

export function javaHookKind(targetReady: TargetReady): HookKindDefinition {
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
    normalizer: new AndroidHookNormalizer(),
    createManager: (frookyAgent) => new AndroidHookManager(AndroidStackTrace, frookyAgent),
    onAgentCreated: (frookyAgent, hookManager) => {
      targetReady.holdBackApp(hookManager, frookyAgent.whenTargetReadyHandled());
    },
    describeTarget: (hook) => `${hook.javaClass}.${hook.method}`,
    lookupKey: (hook) => (hook.classLoader ? `${hook.javaClass}@${hook.classLoader}` : hook.javaClass),
    describeLookup: (hook) => `Java class '${hook.javaClass}'${hook.classLoader ? ` from class loader '${hook.classLoader}'` : ""}`,
  });
}

export function androidHookKinds(targetReady: TargetReady): HookKindDefinition[] {
  return [javaHookKind(targetReady), nativeHookKind(AndroidStackTrace, "Android")];
}
