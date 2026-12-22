import type Java from "frida-java-bridge";
import type { CallCounts } from "../../shared/hook/retiredCalls";
import { RetiredCalls } from "../../shared/hook/retiredCalls";
import { logger } from "../../shared/logger";
import { areStacksRead, currentStackNumber } from "../androidStackTrace";
import { revertJavaHook } from "../javaBridgeWorkarounds";
import { forgetMethods } from "../javaCallerFilter";

export function countCalls(calls: CallCounts, implementation: Java.MethodImplementation): Java.MethodImplementation {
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

type RetiredReplacement = { replacement?: unknown; release?: () => void; lastStack: number };

function releaseSafely({ replacement, release }: RetiredReplacement): void {
  try {
    if (replacement) forgetMethods();
    release?.();
  } catch (e) {
    logger.warn(`Failed to release what an unhooked Java method used: ${e}`);
  }
}

// Keeps reverted replacements alive until no thread can still be inside them. Setting `implementation = null` drops
// frida-java-bridge's only reference to the cloned ArtMethod and NativeCallback, which crashes if GC collects them
// while a thread is still routed through them, or while a captured Java stack that has them is read.
export class RetiredReplacements extends RetiredCalls<RetiredReplacement> {
  constructor(idleMs?: number) {
    super(idleMs, ({ lastStack }) => areStacksRead(lastStack), releaseSafely);
  }

  revert(method: Java.Method, calls: CallCounts): void {
    const replacement = method.implementation;
    revertJavaHook(method);
    this.add(calls, { replacement, lastStack: currentStackNumber() });
  }

  releaseWhenIdle(calls: CallCounts, release: () => void): void {
    this.add(calls, { release, lastStack: currentStackNumber() });
  }
}
