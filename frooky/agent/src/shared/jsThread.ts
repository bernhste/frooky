import { CURRENT_PLATFORM } from "./platform";

// Captured at script load, which runs on Frida's JS thread (hooks and observers run on app threads).
const jsThreadId = Process.getCurrentThreadId();

export const JS_THREAD_POLL_MS = 20;

const queuedTimers: { callback: () => void; delayMs: number }[] = [];

export function isJsThread(): boolean {
  return Process.getCurrentThreadId() === jsThreadId;
}

// On Android/Linux, an app thread calling setTimeout() wakes Frida's main loop via libc write(); a hook on write()
// walking the Java stack deadlocks on Frida's main-loop lock. Darwin has no Java stack walk, so setTimeout() is direct.
const needsPollingQueue = CURRENT_PLATFORM === "android";

export function setTimeoutOnJsThread(callback: () => void, delayMs: number): void {
  if (!needsPollingQueue || isJsThread()) setTimeout(callback, delayMs);
  else queuedTimers.push({ callback, delayMs });
}

export function runOnJsThread(callback: () => void): void {
  setTimeoutOnJsThread(callback, 0);
}

if (needsPollingQueue) {
  setInterval(() => {
    for (const { callback, delayMs } of queuedTimers.splice(0)) setTimeout(callback, delayMs);
  }, JS_THREAD_POLL_MS);
}
