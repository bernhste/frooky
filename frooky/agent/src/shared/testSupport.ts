// Helpers for the agent tests, which run on Android (`linux`) and iOS (`darwin`)

import { isJsThread, runOnJsThread } from "./jsThread";
import { sleepMilliseconds } from "./utils";

export const onAndroid = Process.platform === "linux";
export const onIos = Process.platform === "darwin";

type TestFn = Parameters<typeof it>[1];

// How long waitUntil() and within() wait before they fail. Only a hang detector: a passing test waits milliseconds,
// and a slow device only makes it wait longer, never fail.
export const HANG_TIMEOUT_MS = 30000;
// how often waitUntil() checks its condition
const POLL_MS = 5;

// Waits until `condition` holds, failing with `what` if it doesn't within HANG_TIMEOUT_MS. `attempt` runs before each
// check, e.g. a call that a hook only sees once Frida committed it.
export async function waitUntil(condition: () => boolean, what: string, attempt?: () => void): Promise<void> {
  const deadline = Date.now() + HANG_TIMEOUT_MS;
  for (;;) {
    attempt?.();
    if (condition()) return;
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleepMilliseconds(POLL_MS);
  }
}

// Interceptor changes are only committed once no thread runs a JS callback, which can take a moment while the app
// keeps hitting other hooks (e.g. frida-java-bridge's), so this calls until the hook fires
export function untilHooked(call: () => void, fired: () => boolean): Promise<void> {
  return waitUntil(fired, "the hook to fire", () => {
    if (!fired()) call();
  });
}

// `promise`, failing with `what` if it doesn't settle within HANG_TIMEOUT_MS
export function within<T>(promise: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`Timed out waiting for ${what}`)), HANG_TIMEOUT_MS)));
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Something a callback or another thread signals, e.g. that an app thread reached a hook. A test awaits `promise`
// instead of sleeping for a time in which it usually happens. An app thread resolves it on Frida's JS thread: one that
// blocks right after resolving, e.g. in Gate.wait(), would leave the promise's reactions unrun.
export type Signal<T> = { promise: Promise<T>; resolve: (value: T) => void; readonly signaled: boolean };

export function signal<T = void>(): Signal<T> {
  let resolve!: (value: T) => void;
  let signaled = false;
  const promise = new Promise<T>((r) => (resolve = r));
  return {
    promise,
    resolve: (value: T) => {
      signaled = true;
      if (isJsThread()) resolve(value);
      else runOnJsThread(() => resolve(value));
    },
    get signaled() {
      return signaled;
    },
  };
}

// Whether `promise` has settled, read synchronously, e.g. to check that a call is still held back while the test
// knows it can't go on
export function settledState(promise: Promise<unknown>): { readonly settled: boolean } {
  const state = { settled: false };
  promise.then(
    () => (state.settled = true),
    () => (state.settled = true),
  );
  return state;
}

// A test of what only one platform has, e.g. bionic, the Android linker or ELF sections. It is reported as skipped on
// the other platform.
export function itOnAndroid(name: string, fn: TestFn): void {
  (onAndroid ? it : it.skip)(name, fn);
}

export function itOnIos(name: string, fn: TestFn): void {
  (onIos ? it : it.skip)(name, fn);
}

// The module that defines the C function `name`: libc.so on Android; on iOS one of libSystem's libraries, e.g.
// libsystem_c.dylib for `atoi` and libsystem_pthread.dylib for `pthread_mutex_lock`
export function moduleDefining(name: string): Module {
  return Process.getModuleByAddress(Module.getGlobalExportByName(name));
}

// `libc.so` or `libsystem_c.dylib`, which defines atoi, atol, getenv and qsort on both platforms
export const LIBC = moduleDefining("atoi").name;

// e.g. `^libc\.so$`, a callerFilter or module pattern that matches only `moduleName`
export const exactName = (moduleName: string): string => `^${moduleName.replace(/[.+?^${}()|[\]\\]/g, "\\$&")}$`;

// The function that returns the address of the calling thread's errno: bionic's `__errno()`, Darwin's `__error()`
export const ERRNO_LOCATION = Module.getGlobalExportByName(onAndroid ? "__errno" : "__error");

// The UTF-8 bytes of `text`, e.g. to build a string in memory; `text` must not contain U+0000
export function utf8Bytes(text: string): number[] {
  const utf8 = Memory.allocUtf8String(text);
  const bytes: number[] = [];
  for (let byte = utf8.readU8(); byte !== 0; byte = utf8.add(bytes.length).readU8()) bytes.push(byte);
  return bytes;
}

// Runs `fn` on a new thread and waits for it
export function runOnNewThread(fn: () => void): void {
  const cm = new CModule(
    `
    extern int pthread_create(void *, const void *, void *(*)(void *), void *);
    extern int pthread_join(void *, void **);
    void run(void *(*fn)(void *)) {
      void *thread;
      if (pthread_create(&thread, 0, fn, 0) == 0) pthread_join(thread, 0);
    }
    `,
    { pthread_create: Module.getGlobalExportByName("pthread_create"), pthread_join: Module.getGlobalExportByName("pthread_join") },
  );
  const onThread = new NativeCallback(
    () => {
      fn();
      return ptr(0);
    },
    "pointer",
    ["pointer"],
  );
  new NativeFunction(cm.run, "void", ["pointer"])(onThread);
}
