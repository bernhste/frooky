import Java from "frida-java-bridge";
import type { PrepareCalls, RunOnThread, StressCase } from "./harness";
import { callThroughLfind } from "./nativeCases";

const MARKER = "frooky-stress";
// Unlikely as the length of a read of the app.
const READ_LENGTH = 4321;
// O_NONBLOCK | O_APPEND, which the app hardly ever opens a file with.
const RARE_FLAGS = 0xc00;

// Below the default maxDepth, so that the event of every level has the marker.
const RECURSION_DEPTH = 6;

// ArrayList.equals() calls itself for every level.
function nestedList(): Java.Wrapper {
  const [ArrayList, Collections] = [Java.use("java.util.ArrayList"), Java.use("java.util.Collections")];
  let element = Java.use("java.lang.String").$new(MARKER);
  for (let level = 0; level < RECURSION_DEPTH; level++) element = ArrayList.$new(Collections.singletonList(element));
  return Java.retain(element);
}

// HashMap, which the decoders, the Java bridge and the code that writes a stack trace use themselves.
export function javaStressCases(runOnOwnThread: RunOnThread): StressCase[] {
  const prepareCalls: PrepareCalls = (count) => {
    const map = Java.retain(Java.use("java.util.HashMap").$new());
    return {
      call() {
        for (let i = 0; i < count; i++) {
          map.put(MARKER, "value");
          map.get(MARKER);
        }
      },
      dispose: () => map.$dispose(),
    };
  };
  return [
    {
      name: "java and native: patterns for the app, javax.crypto and libcrypto",
      prepareCalls: (count) => {
        const mac = Java.retain(Java.use("javax.crypto.Mac").getInstance("HmacSHA256"));
        mac.init(Java.use("javax.crypto.spec.SecretKeySpec").$new(Array(32).fill(1), "HmacSHA256"));
        return {
          call() {
            for (let i = 0; i < count; i++) {
              mac.doFinal(Array(16).fill(i));
              mac.getAlgorithm();
            }
          },
          dispose: () => mac.$dispose(),
        };
      },
      runOnOwnThread,
      eventsPerCall: 1,
      // doFinal() calls other hooked methods, how many differs between Android versions.
      ownEvent: /"method":"getAlgorithm"/,
      hooksMayWait: true,
      config: {
        settings: { javaStackTrace: true },
        hookCollections: [
          { javaClass: "javax.crypto.*", hooks: ["*"] },
          { javaClass: "org.owasp.mastestapp.*", hooks: ["*"] },
          { module: "libcrypto.so", hooks: ["HMAC_*", "SHA256_*"] },
        ],
      },
    },
    {
      name: "java: HashMap, javaStackTrace",
      prepareCalls,
      runOnOwnThread,
      eventsPerCall: 2,
      ownEvent: new RegExp(MARKER),
      config: {
        settings: { javaStackTrace: true, maxStackFrames: 64, maxItems: 500, maxLength: 500, maxDepth: 5 },
        hookCollections: [{ javaClass: "java.util.HashMap", hooks: ["put", "putAll", "get", "containsKey", "remove", "entrySet"] }],
      },
    },
    {
      // The app uses HashMap too, so that the argFilter also drops calls.
      name: "java: HashMap, argFilter and callerFilter keep the calls of the test, javaStackTrace",
      prepareCalls,
      runOnOwnThread,
      eventsPerCall: 2,
      ownEvent: new RegExp(MARKER),
      config: {
        settings: { javaStackTrace: true, callerFilter: { not: { startsWith: "com.example." } } },
        hookCollections: [
          {
            javaClass: "java.util.HashMap",
            hooks: [
              {
                method: "put",
                params: [
                  ["java.lang.Object", "key", { argFilter: { equals: MARKER } }],
                  ["java.lang.Object", "value"],
                ],
              },
              { method: "get", params: [["java.lang.Object", "key", { argFilter: { equals: MARKER } }]] },
            ],
          },
        ],
      },
    },
    {
      name: "java: method that throws, javaStackTrace",
      prepareCalls: (count) => ({
        call() {
          const integer = Java.use("java.lang.Integer");
          for (let i = 0; i < count; i++) {
            try {
              integer.parseInt(MARKER);
            } catch (_) {}
          }
        },
      }),
      runOnOwnThread,
      eventsPerCall: 1,
      ownEvent: new RegExp(MARKER),
      config: {
        settings: { javaStackTrace: true },
        hookCollections: [{ javaClass: "java.lang.Integer", hooks: [{ method: "parseInt", params: [["java.lang.String", "s"]] }] }],
      },
    },
    {
      name: "java: method that calls itself, javaStackTrace",
      prepareCalls(count) {
        const [first, second] = [nestedList(), nestedList()];
        return {
          call() {
            for (let i = 0; i < count; i++) first.equals(second);
          },
          dispose() {
            first.$dispose();
            second.$dispose();
          },
        };
      },
      runOnOwnThread,
      eventsPerCall: RECURSION_DEPTH,
      ownEvent: new RegExp(MARKER),
      config: {
        settings: { javaStackTrace: true, maxStackFrames: 64 },
        hookCollections: [{ javaClass: "java.util.ArrayList", hooks: ["equals"] }],
      },
    },
  ];
}

// Copies of a small library, each of which the linker loads as a library of its own. None is unloaded, as apps hardly ever
// do that: while libraries unload, Frida's DebugSymbol.fromAddress() can hang (Android 16, x86_64).
function loadingCase(libc: Module): StressCase {
  const LIBRARIES = 100;
  const PAUSE_US = 40_000;
  const RTLD_NOW = 2;
  const dlopen = new NativeFunction(Module.getGlobalExportByName("dlopen"), "pointer", ["pointer", "int"]);
  const unlink = new NativeFunction(libc.getExportByName("unlink"), "int", ["pointer"]);
  const usleep = new NativeFunction(libc.getExportByName("usleep"), "int", ["uint"]);
  const packageName = String.fromCharCode(...new Uint8Array(File.readAllBytes("/proc/self/cmdline"))).split("\0")[0];
  let loaded = 0;
  let library: ArrayBuffer | undefined;
  return {
    name: "native: libraries load, nativeStackTrace",
    // lfind() stops as soon as the function returns 0.
    prepareCalls: callThroughLfind(libc.getExportByName("atoi"), Memory.allocUtf8String(`1 ${MARKER}`)),
    eventsPerCall: 1,
    ownEvent: new RegExp(MARKER),
    meanwhile() {
      if (loaded === LIBRARIES) return false;
      library ??= File.readAllBytes("/system/lib64/libz.so");
      const path = `/data/data/${packageName}/cache/libstress${loaded++}.so`;
      File.writeAllBytes(path, library);
      const nativePath = Memory.allocUtf8String(path);
      const handle = dlopen(nativePath, RTLD_NOW);
      unlink(nativePath);
      usleep(PAUSE_US);
      return !handle.isNull();
    },
    hooksMayWait: true,
    config: {
      settings: { nativeStackTrace: true, javaStackTrace: true },
      hookCollections: [
        { module: "libc.so", hooks: [{ symbol: "atoi", params: [["const char *", "text"]] }] },
        { module: "libstress*.so", hooks: ["inflate*"] },
      ],
    },
  };
}

// The comparison function of every qsort() calls qsort() for the next level.
function recursionCase(libc: Module): StressCase {
  // Tells these calls from others.
  const ELEMENT_SIZE = 43;
  const qsort = new NativeFunction(libc.getExportByName("qsort"), "void", ["pointer", "size_t", "size_t", "pointer"]);
  const level = (depth: number): (() => void) => {
    const elements = Memory.alloc(2 * ELEMENT_SIZE);
    const next = depth > 1 ? level(depth - 1) : () => {};
    const compare = new NativeCallback(
      () => {
        next();
        return 0;
      },
      "int",
      ["pointer", "pointer"],
    );
    return () => qsort(elements, 2, ELEMENT_SIZE, compare);
  };
  return {
    name: "native: function that calls itself, nativeStackTrace",
    prepareCalls(count) {
      const call = level(RECURSION_DEPTH);
      return {
        call() {
          for (let i = 0; i < count; i++) call();
        },
      };
    },
    eventsPerCall: RECURSION_DEPTH,
    ownEvent: new RegExp(`"value":"?${ELEMENT_SIZE}\\b`),
    config: {
      settings: { nativeStackTrace: true, maxStackFrames: 64 },
      hookCollections: [
        {
          module: "libc.so",
          hooks: [
            {
              symbol: "qsort",
              params: [
                ["void *", "base"],
                ["size_t", "count"],
                ["size_t", "size"],
              ],
            },
          ],
        },
      ],
    },
  };
}

// The system calls the hooked function itself, so no frame of this script takes space on the small stacks.
function threadCases(libc: Module): StressCase[] {
  const SMALL_STACK_BYTES = 48 * 1024;
  const SIGNAL = 50;
  const SA_ONSTACK = 0x08000000;
  const int = (name: string, ...args: NativeFunctionArgumentType[]) => new NativeFunction(libc.getExportByName(name), "int", args as any) as any;
  const attributes = Memory.alloc(128);
  int("pthread_attr_init", "pointer")(attributes);
  int("pthread_attr_setstacksize", "pointer", "size_t")(attributes, SMALL_STACK_BYTES);
  const create = int("pthread_create", "pointer", "pointer", "pointer", "pointer");
  const join = int("pthread_join", "pointer", "pointer");
  const text = Memory.allocUtf8String(MARKER);
  const atoi = libc.getExportByName("atoi");

  // struct sigaction of 64-bit bionic: int sa_flags, then the handler at offset 8.
  const action = Memory.alloc(32);
  action.writeInt(SA_ONSTACK);
  action.add(8).writePointer(libc.getExportByName("ffs"));
  const raise = int("raise", "int");
  let handlerIsSet = false;

  return [
    {
      name: "native: thread with a stack of 48 KB, nativeStackTrace",
      prepareCalls(count) {
        const thread = Memory.alloc(Process.pointerSize);
        return {
          call() {
            for (let i = 0; i < count; i++) {
              if (create(thread, attributes, atoi, text) !== 0) throw new Error("pthread_create failed");
              join(thread.readPointer(), NULL);
            }
          },
        };
      },
      eventsPerCall: 1,
      ownEvent: /low-stack/,
      config: {
        settings: { nativeStackTrace: true, javaStackTrace: true },
        hookCollections: [{ module: "libc.so", hooks: [{ symbol: "atoi", params: [["const char *", "text"]] }] }],
      },
    },
    {
      name: "native: signal handler, nativeStackTrace",
      prepareCalls(count) {
        if (!handlerIsSet && int("sigaction", "int", "pointer", "pointer")(SIGNAL, action, NULL) !== 0) throw new Error("sigaction failed");
        handlerIsSet = true;
        return {
          call() {
            for (let i = 0; i < count; i++) raise(SIGNAL);
          },
        };
      },
      eventsPerCall: 1,
      ownEvent: /signal-stack/,
      config: {
        settings: { nativeStackTrace: true, javaStackTrace: true },
        hookCollections: [{ module: "libc.so", hooks: [{ symbol: "ffs", params: [["int", "signal"]] }] }],
      },
    },
  ];
}

// No case hooks write(): Frida calls it while it holds a lock that the hook's thread waits for, which hangs the app.
export function libcStressCases(): StressCase[] {
  const libc = Process.getModuleByName("libc.so");
  const int = (name: string, ...args: NativeFunctionArgumentType[]) => new NativeFunction(libc.getExportByName(name), "int", args as any) as any;
  const [open, read] = [int("open", "pointer", "int"), int("read", "int", "pointer", "size_t")];
  const [lock, unlock] = [int("pthread_mutex_lock", "pointer"), int("pthread_mutex_unlock", "pointer")];
  const strcmp = int("strcmp", "pointer", "pointer");
  const malloc = new NativeFunction(libc.getExportByName("malloc"), "pointer", ["size_t"]);
  const free = new NativeFunction(libc.getExportByName("free"), "void", ["pointer"]);

  const devZero = open(Memory.allocUtf8String("/dev/zero"), 0);
  const missingFile = Memory.allocUtf8String(`/${MARKER}`);
  const repeat =
    (prepareCall: () => () => void): PrepareCalls =>
    (count) => {
      const call = prepareCall();
      return {
        call() {
          for (let i = 0; i < count; i++) call();
        },
      };
    };

  return [
    loadingCase(libc),
    recursionCase(libc),
    ...threadCases(libc),
    {
      name: "native: read hooked three times, and what its decoder calls",
      prepareCalls: repeat(() => {
        const buffer = Memory.alloc(READ_LENGTH);
        return () => read(devZero, buffer, READ_LENGTH);
      }),
      eventsPerCall: 3,
      ownEvent: new RegExp(`"symbol":"read".*("/dev/zero"|${READ_LENGTH})`),
      config: {
        settings: { maxLength: 256 },
        hookCollections: [
          {
            module: "libc.so",
            hooks: [
              "readlink",
              "readlinkat",
              "getsockname",
              "getpeername",
              "getsockopt",
              "fstat",
              "lseek",
              "strerror",
              "open",
              "openat",
              "close",
              "mmap",
              "mprotect",
              "read",
              {
                symbol: "read",
                params: [
                  ["int", "fd"],
                  ["void *", "buf", { direction: "out", slice: { length: "$ret" } }],
                  ["size_t", "count"],
                ],
                returns: "ssize_t",
              },
              { symbol: "read", params: [["int", "fd", { decoder: "fd" }]] },
            ],
          },
        ],
      },
    },
    {
      name: "native: libc's file functions, nativeStackTrace",
      prepareCalls: repeat(() => () => open(missingFile, 0)),
      eventsPerCall: 1,
      ownEvent: new RegExp(`"symbol":"open".*${MARKER}`),
      config: {
        settings: { nativeStackTrace: true, maxStackFrames: 32, maxLength: 256 },
        hookCollections: [{ module: "libc.so", hooks: ["open", "openat", "close", "read", "mmap"] }],
      },
    },
    {
      name: "native: open, argFilter of the second param keeps the calls of the test, nativeStackTrace",
      prepareCalls: repeat(() => () => open(missingFile, RARE_FLAGS)),
      eventsPerCall: 1,
      ownEvent: new RegExp(`"symbol":"open".*${MARKER}`),
      config: {
        settings: { nativeStackTrace: true },
        hookCollections: [
          {
            module: "libc.so",
            hooks: [
              {
                symbol: "open",
                params: [
                  ["const char *", "path"],
                  ["int", "flags", { argFilter: { equals: RARE_FLAGS } }],
                ],
                returns: "int",
              },
            ],
          },
        ],
      },
    },
    {
      name: "native: allocator, strcmp and locks, callerFilter drops",
      prepareCalls: repeat(() => {
        // Zeros are an unlocked mutex in bionic.
        const mutex = Memory.alloc(64);
        return () => {
          free(malloc(16));
          strcmp(missingFile, missingFile);
          lock(mutex);
          unlock(mutex);
        };
      }),
      eventsPerCall: 0,
      config: {
        settings: { callerFilter: { equals: "libreceiveString.so" } },
        hookCollections: [
          {
            module: "libc.so",
            hooks: [
              {
                symbol: "malloc",
                settings: { nativeStackTrace: true, javaStackTrace: true, maxStackFrames: 16 },
                params: [["size_t", "size"]],
                returns: "void *",
              },
              { symbol: "free", params: [["void *", "ptr"]] },
              {
                symbol: "strcmp",
                params: [
                  ["const char *", "s1"],
                  ["const char *", "s2"],
                ],
                returns: "int",
              },
              { symbol: "pthread_mutex_lock", params: [["pthread_mutex_t *", "mutex"]], returns: "int" },
              { symbol: "pthread_mutex_unlock", params: [["pthread_mutex_t *", "mutex"]], returns: "int" },
            ],
          },
        ],
      },
    },
  ];
}
