import { ImmediateReadiness } from "../shared/platform";
import { itOnAndroid, itWithCModule, onIos, runOnNewThread } from "../shared/testSupport";
import { detectUnsafeContext, enterLinker, isOnSignalStack, leaveLinker, setReadiness, stackBounds, watchLinker } from "./unsafeContext";

// NDK libraries the test app doesn't load; one of them is loaded by the dlopen() test.
const UNLOADED_LIBRARY_CANDIDATES = ["libsensorndk.so", "libtextclassifier_hash.so", "libneuralnetworks.so"];

describe("detectUnsafeContext()", () => {
  it("returns undefined by default and before-ready while readiness is pending", () => {
    const bounds = stackBounds();
    expect(bounds).not.toBeNull();
    // the middle of the current thread's stack
    const sp = bounds!.low.add(bounds!.high.sub(bounds!.low).shr(1));
    expect(detectUnsafeContext({ sp } as CpuContext)).toBeUndefined();

    setReadiness({ promise: new Promise(() => {}), isReady: false });
    try {
      expect(detectUnsafeContext({ sp } as CpuContext)).toBe("before-ready");
    } finally {
      setReadiness(ImmediateReadiness);
    }
    expect(detectUnsafeContext({ sp } as CpuContext)).toBeUndefined();
  });

  it("finds the stack of an app thread without the guard pages below it", () => {
    // Frida hides its own threads' stacks from Process.findRangeByAddress(), so this runs on a new pthread
    let protection: string | undefined;
    runOnNewThread(() => {
      const bounds = stackBounds();
      if (bounds) protection = Process.findRangeByAddress(bounds.low)?.protection;
    });
    expect(protection).toBe("rw-");
  });

  it("takes the context of a NativeCallback, whose sp is on the calling thread's stack", () => {
    // as the callback of a swizzled Objective-C method passes it
    let sp: NativePointer | undefined;
    let detected: string | undefined = "not called";
    const callback = new NativeCallback(
      function (this: CallbackContext) {
        sp = this.context.sp;
        detected = detectUnsafeContext(this.context);
      },
      "void",
      [],
    );
    new NativeFunction(callback, "void", [])();
    const bounds = stackBounds()!;
    expect(sp!.compare(bounds.low) >= 0 && sp!.compare(bounds.high) < 0).toBe(true);
    expect(detected).toBeUndefined();
  });

  it("returns low-stack near the end of the thread's stack", () => {
    const bounds = stackBounds()!;
    expect(detectUnsafeContext({ sp: bounds.low.add(1024) } as CpuContext)).toBe("low-stack");
  });

  it("measures the stack that is left from above the guard pages of an app thread", () => {
    const detected: (string | undefined)[] = [];
    runOnNewThread(() => {
      const { low, high } = stackBounds()!;
      const addresses = [high.sub(1024), low.add(96 * 1024), low.add(32 * 1024), low.add(96 * 1024)];
      for (const sp of addresses) detected.push(detectUnsafeContext({ sp } as CpuContext));
    });
    expect(detected).toEqual([undefined, undefined, "low-stack", undefined]);
  });

  itOnAndroid("returns undefined inside dlopen() on the loading thread, which holds the linker's lock", () => {
    watchLinker();
    // onAdded runs inside the linker, on the thread that loads the module. A library that fails to load
    // still adds its dependencies first, e.g. libsensor.so for libsensorndk.so.
    const detected: (string | undefined)[] = [];
    const observer = Process.attachModuleObserver({
      onAdded() {
        detected.push(detectUnsafeContext());
      },
    });
    // through libdl like an app's dlopen(), not Module.load()
    const dlopen = new NativeFunction(Process.getModuleByName("libdl.so").getExportByName("dlopen"), "pointer", ["pointer", "int"]);
    try {
      // attaching the observer reports the loaded modules, which aren't in dlopen()
      detected.length = 0;
      for (const library of UNLOADED_LIBRARY_CANDIDATES) {
        // RTLD_NOW
        dlopen(Memory.allocUtf8String(library), 2);
        if (detected.length > 0) break;
      }
    } finally {
      observer.detach();
    }
    expect(detected.length).toBeGreaterThan(0);
    expect(detected.filter((reason) => reason !== undefined)).toEqual([]);
    expect(detectUnsafeContext()).toBeUndefined();
  });

  it("returns linker-busy while dlopen() runs on another thread", () => {
    // a thread id that isn't this thread's
    const otherThreadId = Process.getCurrentThreadId() + 1;
    enterLinker(otherThreadId);
    try {
      expect(detectUnsafeContext()).toBe("linker-busy");
    } finally {
      leaveLinker(otherThreadId);
    }
    expect(detectUnsafeContext()).toBeUndefined();
  });

  itWithCModule("keeps sigaltstack checks isolated across concurrent threads", () => {
    // stack_t of the platform
    const cm = new CModule(
      `
      #include <glib.h>
      typedef struct {
        void *ss_sp;
        ${onIos ? "unsigned long ss_size; int ss_flags;" : "int ss_flags; unsigned long ss_size;"}
      } stack_t_abi;
      typedef struct {
        void (*fn)(void *);
        void *arg;
        void *alt_stack;
        unsigned long alt_size;
        gint *ready;
        gint *go;
      } WorkerArgs;
      extern int pthread_create(void *, const void *, void *(*)(void *), void *);
      extern int pthread_join(unsigned long, void **);
      extern int sigaltstack(const stack_t_abi *, stack_t_abi *);
      extern int sched_yield(void);

      static void *worker(void *raw) {
        WorkerArgs *w = (WorkerArgs *)raw;
        if (w->alt_stack != 0) {
          stack_t_abi ss;
          ss.ss_sp = w->alt_stack;
          ss.ss_flags = 0;
          ss.ss_size = w->alt_size;
          sigaltstack(&ss, 0);
        }
        g_atomic_int_add(w->ready, 1);
        while (g_atomic_int_add(w->go, 0) == 0) sched_yield();
        w->fn(w->arg);
        return 0;
      }

      void run_pair(void (*fn_a)(void *), void *arg_a, void *alt_stack, unsigned long alt_size,
                    void (*fn_b)(void *), void *arg_b) {
        gint ready = 0;
        gint go = 0;
        WorkerArgs a = { fn_a, arg_a, alt_stack, alt_size, &ready, &go };
        WorkerArgs b = { fn_b, arg_b, 0, 0, &ready, &go };
        unsigned long ta = 0, tb = 0;
        if (pthread_create(&ta, 0, worker, &a) != 0) return;
        if (pthread_create(&tb, 0, worker, &b) != 0) {
          g_atomic_int_add(&go, 1);
          pthread_join(ta, 0);
          return;
        }
        while (g_atomic_int_add(&ready, 0) < 2) sched_yield();
        g_atomic_int_add(&go, 1);
        pthread_join(ta, 0);
        pthread_join(tb, 0);
      }
      `,
      {
        pthread_create: Module.getGlobalExportByName("pthread_create"),
        pthread_join: Module.getGlobalExportByName("pthread_join"),
        sigaltstack: Module.getGlobalExportByName("sigaltstack"),
        sched_yield: Module.getGlobalExportByName("sched_yield"),
      },
    );

    const altSize = 64 * 1024;
    const altStack = Memory.alloc(altSize);
    const spOnAlt = altStack.add(4096);
    const iterations = 150;
    let onAltMismatches = 0;
    let offAltMismatches = 0;
    let onAltRan = 0;
    let offAltRan = 0;

    const onAltThread = new NativeCallback(
      () => {
        for (let i = 0; i < iterations; i++) {
          onAltRan++;
          if (!isOnSignalStack({ sp: spOnAlt } as CpuContext)) onAltMismatches++;
        }
      },
      "void",
      ["pointer"],
    );
    const offAltThread = new NativeCallback(
      () => {
        for (let i = 0; i < iterations; i++) {
          offAltRan++;
          if (isOnSignalStack({ sp: spOnAlt } as CpuContext)) offAltMismatches++;
        }
      },
      "void",
      ["pointer"],
    );

    new NativeFunction(cm.run_pair, "void", ["pointer", "pointer", "pointer", "ulong", "pointer", "pointer"])(
      onAltThread,
      ptr(0),
      altStack,
      altSize,
      offAltThread,
      ptr(0),
    );

    expect(onAltRan).toBe(iterations);
    expect(offAltRan).toBe(iterations);
    expect(onAltMismatches).toBe(0);
    expect(offAltMismatches).toBe(0);
  });
});

export {};
