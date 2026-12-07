// Frida's JS thread: the thread that loads the script, which also runs RPC calls and timers. Hook callbacks, module
// observer callbacks and, in a spawned app, the Java.perform() callback run on the app's threads.
const jsThreadId = Process.getCurrentThreadId();

// how often the JS thread picks up the timers that app threads asked for
export const JS_THREAD_POLL_MS = 20;

const queuedTimers: { callback: () => void; delayMs: number }[] = [];

export function isJsThread(): boolean {
  return Process.getCurrentThreadId() === jsThreadId;
}

// On Android/Linux, an app thread calling setTimeout() wakes Frida's main loop via libc write(); a hook on write()
// walking the Java stack deadlocks on Frida's main-loop lock. Darwin has no Java stack walk, so setTimeout() is direct.
const needsPollingQueue = Process.platform !== "darwin";

export function setTimeoutOnJsThread(callback: () => void, delayMs: number): void {
  if (!needsPollingQueue || isJsThread()) setTimeout(callback, delayMs);
  else queuedTimers.push({ callback, delayMs });
}

// Schedules `callback` asynchronously on Frida's JS thread without running it on the caller's stack.
export function runOnJsThread(callback: () => void): void {
  setTimeoutOnJsThread(callback, 0);
}

if (needsPollingQueue) {
  setInterval(() => {
    for (const { callback, delayMs } of queuedTimers.splice(0)) setTimeout(callback, delayMs);
  }, JS_THREAD_POLL_MS);
}
