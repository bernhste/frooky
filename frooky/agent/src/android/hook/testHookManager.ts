import type { FrookyAgent } from "../../FrookyAgent";
import { PlatformStackTrace } from "../../shared/platformStackTrace";
import { JavaHookManager } from "./javaHookManager";

// prepareDetach() waits at least this long. Only tests can wait this briefly: hardly any app thread calls what they hook.
const TEST_IDLE_MS = 100;

export function createTestHookManager(stackTrace: PlatformStackTrace, agent: FrookyAgent): JavaHookManager {
  return new JavaHookManager(stackTrace, agent, TEST_IDLE_MS);
}
