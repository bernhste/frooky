// Prevents infinite recursion when hook code (decoding, stack traces, frida-java-bridge) calls
// hooked methods or functions. Shared across Java and native hooks.
const threadsInHookCode = new Set<number>();

export function enterHookCode(): number | undefined {
  const tid = Process.getCurrentThreadId();
  if (threadsInHookCode.has(tid)) return undefined;
  threadsInHookCode.add(tid);
  return tid;
}

export function leaveHookCode(tid: number): void {
  threadsInHookCode.delete(tid);
}

// `run`, skipped on a thread that is in hook code already. Wrapped once per hook and with plain parameters, as `run` takes
// at most four, so that a call allocates nothing.
export function guardHookCode<F extends (...args: any[]) => unknown>(
  run: F,
  onError: (e: unknown) => void,
): (...args: Parameters<F>) => ReturnType<F> | undefined {
  const guarded = (a?: unknown, b?: unknown, c?: unknown, d?: unknown): unknown => {
    const tid = enterHookCode();
    if (tid === undefined) return undefined;
    try {
      return run(a, b, c, d);
    } catch (e) {
      onError(e);
      return undefined;
    } finally {
      leaveHookCode(tid);
    }
  };
  return guarded as (...args: unknown[]) => ReturnType<F> | undefined;
}
