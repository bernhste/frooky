import type { HookKind } from "../hook/hook";
import { BaseEvent } from "./baseEvent";

export type HookState = "hooked" | "waiting" | "notFound" | "skipped" | "removed";

export type HookStateDetails = { waitsFor?: string; reason?: string };

// A change of what a hook does: the record of the output that says from when on its calls are recorded, or why not.
export class HookStateEvent extends BaseEvent {
  readonly type = "hook";

  constructor(
    readonly state: HookState,
    readonly hookFile: string | undefined,
    readonly kind: HookKind,
    // The fields that name the method or function, as in the records of its calls.
    readonly target: Record<string, unknown>,
    readonly details: HookStateDetails = {},
  ) {
    super();
  }

  toJSON(): Record<string, unknown> {
    const { id, timestamp, type, state, hookFile, kind, target, details } = this;
    return { id, timestamp, type, state, hookFile, kind, ...target, ...details };
  }
}
