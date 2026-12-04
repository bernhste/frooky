import { PlatformHookKind } from "../FrookyAgent";
import { AndroidStackTrace } from "./androidStackTrace";
import { AndroidHookManager } from "./hook/androidHookManager";
import { AndroidHookNormalizer } from "./hook/androidHookNormalizer";
import { TargetReady } from "./targetReady";

// Java hooks, whose manager holds the app back at targetReady until the hooks that waited for it are installed
export function javaHookKind(targetReady: TargetReady): PlatformHookKind {
  return {
    kind: "java",
    label: "Java hook",
    normalizer: new AndroidHookNormalizer(),
    createManager: (frookyAgent) => {
      const hookManager = new AndroidHookManager(AndroidStackTrace, frookyAgent);
      targetReady.holdBackApp(hookManager, frookyAgent.whenTargetReadyHandled());
      return hookManager;
    },
  };
}
