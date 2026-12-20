import Java from "frida-java-bridge";
import { PrepareCalls, RunOnThread, StressCase } from "./harness";

const MARKER = "frooky-stress";
// Unlikely as the length of a read of the app.
const READ_LENGTH = 4321;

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
  ];
}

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
              "write",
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
        hookCollections: [{ module: "libc.so", hooks: ["open", "openat", "close", "read", "write", "mmap"] }],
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
