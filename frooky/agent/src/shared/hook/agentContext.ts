import type { HookEvent } from "../event/hookEvent";
import type { Hook, HookKind } from "./hook";

// What a hook manager needs of the agent.
export interface AgentContext {
  readonly targetReady: Promise<void>;
  readonly isTargetReady: boolean;
  addEventToLog(event: HookEvent, hook?: Hook, decodeMs?: number): void;
  // Sets the hook file of the hooks that the manager is about to install for `source`.
  tagHooks?(hooks: Hook[], source?: string): void;
}

// What holds the app back while the hooks that waited for targetReady are installed.
export interface HoldBackContext {
  hookManager(kind: HookKind): unknown;
  whenTargetReadyHandled(): Promise<void>;
}
