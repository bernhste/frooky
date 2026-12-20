import { CURRENT_PLATFORM } from "./platform";

export const JS_THREAD_POLL_MS = 20;

const pthreadMainNp = CURRENT_PLATFORM === "ios" ? new NativeFunction(Module.getGlobalExportByName("pthread_main_np"), "int", []) : undefined;

function isMainThread(): boolean {
  return pthreadMainNp ? pthreadMainNp() === 1 : Process.getCurrentThreadId() === Process.id;
}

// Captured at script load, which runs on Frida's JS thread (hooks and observers run on app threads).
let jsThreadId: ThreadId | undefined = Process.getCurrentThreadId();

// Frida Gadget with `"on_load": "wait"` runs JS on the app's main thread until the app is resumed, and then on a thread of
// its own.
if (isMainThread()) {
  jsThreadId = undefined;
  const captureOwnThread = () => {
    if (isMainThread()) setTimeout(captureOwnThread, JS_THREAD_POLL_MS);
    else jsThreadId = Process.getCurrentThreadId();
  };
  setTimeout(captureOwnThread, JS_THREAD_POLL_MS);
}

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
