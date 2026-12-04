// Helpers for the agent tests, which run on Android (`linux`) and iOS (`darwin`)

export const onAndroid = Process.platform === "linux";
export const onIos = Process.platform === "darwin";

type TestFn = Parameters<typeof it>[1];

// A test of what only one platform has, e.g. bionic, the Android linker or ELF sections. frida-test can't skip a
// test, so it is only registered on that platform.
export function itOnAndroid(name: string, fn: TestFn): void {
  if (onAndroid) it(name, fn);
}

export function itOnIos(name: string, fn: TestFn): void {
  if (onIos) it(name, fn);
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
