import type { HookEvent } from "../event/hookEvent";
import type { Hook, HookKind } from "./hook";

// What a hook manager needs of the agent.
export interface AgentContext {
  readonly targetReady: Promise<void>;
  readonly isTargetReady: boolean;
  addEventToLog(event: HookEvent, hook?: Hook, decodeMs?: number): void;
}

// What holds the app back while the hooks that waited for targetReady are installed.
export interface HoldBackContext {
  hookManager(kind: HookKind): unknown;
  whenTargetReadyHandled(): Promise<void>;
}
