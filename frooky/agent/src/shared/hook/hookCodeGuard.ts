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
