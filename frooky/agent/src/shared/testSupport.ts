import { isJsThread, runOnJsThread } from "./jsThread";
import { CURRENT_PLATFORM } from "./platform";
import { sleepMilliseconds } from "./utils";

export const onAndroid = CURRENT_PLATFORM === "android";
export const onIos = CURRENT_PLATFORM === "ios";

type TestFn = Parameters<typeof it>[1];

export const HANG_TIMEOUT_MS = 30000;
const POLL_MS = 5;

export async function waitUntil(condition: () => boolean, what: string, attempt?: () => void): Promise<void> {
  const deadline = Date.now() + HANG_TIMEOUT_MS;
  for (;;) {
    attempt?.();
    if (condition()) return;
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleepMilliseconds(POLL_MS);
  }
}

// Interceptor changes commit only when no thread is in a JS callback, so retry until the hook fires.
export function untilHooked(call: () => void, fired: () => boolean): Promise<void> {
  return waitUntil(fired, "the hook to fire", () => {
    if (!fired()) call();
  });
}

export function within<T>(promise: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`Timed out waiting for ${what}`)), HANG_TIMEOUT_MS)));
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// App threads resolve on Frida's JS thread so a thread that blocks right after resolving still runs reactions.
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

export function settledState(promise: Promise<unknown>): { readonly settled: boolean } {
  const state = { settled: false };
  promise.then(
    () => (state.settled = true),
    () => (state.settled = true),
  );
  return state;
}

export function itOnAndroid(name: string, fn: TestFn): void {
  (onAndroid ? it : it.skip)(name, fn);
}

export function itOnIos(name: string, fn: TestFn): void {
  (onIos ? it : it.skip)(name, fn);
}

export function moduleDefining(name: string): Module {
  return Process.getModuleByAddress(Module.getGlobalExportByName(name));
}

export const LIBC = moduleDefining("atoi").name;

export const ERRNO_LOCATION = Module.getGlobalExportByName(onAndroid ? "__errno" : "__error");

// sa_family: a u16 on Linux; on Darwin a u8 after `sa_len`, the u8 length of the address
export function writeSockaddrFamily(address: NativePointer, family: number, length: number): void {
  if (onAndroid) {
    address.writeU16(family);
  } else {
    address.writeU8(length);
    address.add(1).writeU8(family);
  }
}

export function utf8Bytes(text: string): number[] {
  const utf8 = Memory.allocUtf8String(text);
  const bytes: number[] = [];
  for (let byte = utf8.readU8(); byte !== 0; byte = utf8.add(bytes.length).readU8()) bytes.push(byte);
  return bytes;
}

export const canCompileCModule = Process.codeSigningPolicy === "optional";

export function describeWithCModule(name: string, fn: () => void): void {
  (canCompileCModule ? describe : describe.skip)(name, fn);
}

export function itWithCModule(name: string, fn: TestFn): void {
  (canCompileCModule ? it : it.skip)(name, fn);
}

export function runOnNewThread(fn: () => void): void {
  const pthreadCreate = new NativeFunction(Module.getGlobalExportByName("pthread_create"), "int", ["pointer", "pointer", "pointer", "pointer"]);
  const pthreadJoin = new NativeFunction(Module.getGlobalExportByName("pthread_join"), "int", ["pointer", "pointer"]);
  const onThread = new NativeCallback(
    () => {
      fn();
      return NULL;
    },
    "pointer",
    ["pointer"],
  );
  const thread = Memory.alloc(Process.pointerSize);
  if (pthreadCreate(thread, NULL, onThread, NULL) === 0) {
    pthreadJoin(thread.readPointer(), NULL);
  }
}
