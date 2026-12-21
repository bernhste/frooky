import Java from "frida-java-bridge";
import { setTimeoutOnJsThread } from "../../shared/jsThread";
import { logger } from "../../shared/logger";
import { sleepMilliseconds } from "../../shared/utils";
import { areStacksRead, currentStackNumber } from "../androidStackTrace";
import { revertJavaHook } from "../javaBridgeWorkarounds";
import { forgetMethods } from "../javaCallerFilter";

const RETIRED_REPLACEMENT_IDLE_MS = 1000;

export type ReplacementCalls = { inFlight: number; finished: number };

export function countCalls(calls: ReplacementCalls, implementation: Java.MethodImplementation): Java.MethodImplementation {
  return function (this: Java.Wrapper, ...args: any[]) {
    calls.inFlight++;
    try {
      return implementation.apply(this, args);
    } finally {
      calls.inFlight--;
      calls.finished++;
    }
  };
}

type RetiredReplacement = { calls: ReplacementCalls; replacement?: unknown; release?: () => void; finished: number; lastStack: number };

function releaseSafely(retired: RetiredReplacement): void {
  try {
    if (retired.replacement) forgetMethods();
    retired.release?.();
  } catch (e) {
    logger.warn(`Failed to release what an unhooked Java method used: ${e}`);
  }
}

// Keeps reverted replacements alive until no thread can still be inside them. Setting `implementation = null` drops
// frida-java-bridge's only reference to the cloned ArtMethod and NativeCallback, which crashes if GC collects them
// while a thread is still routed through them, or while a captured Java stack that has them is read.
export class RetiredReplacements {
  private retired: RetiredReplacement[] = [];
  private releaseScheduled = false;

  constructor(private readonly idleMs = RETIRED_REPLACEMENT_IDLE_MS) {}

  get size(): number {
    return this.retired.length;
  }

  revert(method: Java.Method, calls: ReplacementCalls): void {
    const replacement = method.implementation;
    revertJavaHook(method);
    this.retired.push({ calls, replacement, finished: calls.finished, lastStack: currentStackNumber() });
    this.scheduleRelease();
  }

  releaseWhenIdle(calls: ReplacementCalls, release: () => void): void {
    this.retired.push({ calls, release, finished: calls.finished, lastStack: currentStackNumber() });
    this.scheduleRelease();
  }

  async whenReleased(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (this.retired.length > 0) {
      if (Date.now() >= deadline) return false;
      await sleepMilliseconds(Math.min(50, this.idleMs));
    }
    return true;
  }

  private scheduleRelease(): void {
    if (this.releaseScheduled) return;
    this.releaseScheduled = true;
    setTimeoutOnJsThread(() => {
      this.releaseScheduled = false;
      this.retired = this.retired.filter((retired) => {
        const { inFlight, finished } = retired.calls;
        const idle = inFlight === 0 && finished === retired.finished && areStacksRead(retired.lastStack);
        retired.finished = finished;
        if (idle) releaseSafely(retired);
        return !idle;
      });
      if (this.retired.length > 0) this.scheduleRelease();
    }, this.idleMs);
  }
}
