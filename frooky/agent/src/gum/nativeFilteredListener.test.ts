import { canCompileCModule, describeWithCModule, ERRNO_LOCATION, LIBC, untilHooked, waitUntil } from "../shared/testSupport";
import { sleepMilliseconds } from "../shared/utils";
import { cpuContextAt, cpuContextUnavailableReason, NativeFilteredListener } from "./nativeFilteredListener";

// qsort() calls compare_ints() from the C library, a NativeFunction call comes from Frida's agent. Module level: its
// code must outlive the hooks on it. Returns 1 for different values in either order, as the order in which bionic's
// qsort() passes them differs between Android versions.
// CFabric, Frida's CModule compiler, optimizes: `noinline` keeps the calls to the hooked functions, and the `volatile`
// results keep them from becoming tail calls, whose return address isn't in the caller.
const libc = Process.getModuleByName(LIBC);
const cm = canCompileCModule
  ? new CModule(
      `
  #include <glib.h>
  extern int *__errno (void);
  extern int pthread_create (void *, const void *, void *(*)(void *), void *);
  extern int pthread_join (unsigned long, void **);
  extern int sched_yield (void);

  int compare_ints (const int *a, const int *b) {
    *__errno () = 7;
    return *a != *b;
  }

  __attribute__ ((noinline)) gsize sink_four (gsize a, gsize b, gsize c, gsize d) {
    return a + b + c + d;
  }

  typedef struct {
    int iterations;
    gint *ready;
    gint *go;
    gint *stop;
  } LoopArgs;

  static void *filtered_worker (void *raw) {
    LoopArgs *args = (LoopArgs *) raw;
    g_atomic_int_add (args->ready, 1);
    while (g_atomic_int_add (args->go, 0) == 0)
      sched_yield ();
    gsize sum = 0;
    for (int i = 0; i < args->iterations; i++)
      sum += sink_four (0x100, 0x101, 0x102, 0x103);
    return (void *) sum;
  }

  void run_filtered_workers (int thread_count, int iterations) {
    gint ready = 0;
    gint go = 0;
    LoopArgs args = { iterations, &ready, &go, 0 };
    unsigned long threads[8];
    int created = 0;
    for (int i = 0; i < thread_count && i < 8; i++) {
      if (pthread_create (&threads[i], 0, filtered_worker, &args) == 0)
        created++;
    }
    while (g_atomic_int_add (&ready, 0) < created)
      sched_yield ();
    g_atomic_int_add (&go, 1);
    for (int i = 0; i < created; i++)
      pthread_join (threads[i], 0);
  }

  __attribute__ ((noinline)) gsize call_sink_four (void) {
    volatile gsize sum = sink_four (0x100, 0x101, 0x102, 0x103);
    return sum;
  }

  void call_sink_four_end (void) {}

  __attribute__ ((noinline)) double scale_mixed (int count, double ratio, float offset) {
    return ratio * count + offset;
  }

  __attribute__ ((noinline)) double call_scale_mixed (void) {
    volatile double scaled = scale_mixed (3, 1.5, 0.25f);
    return scaled;
  }

  void call_scale_mixed_end (void) {}

  static void *continuous_worker (void *raw) {
    LoopArgs *args = (LoopArgs *) raw;
    g_atomic_int_add (args->ready, 1);
    gsize sum = 0;
    while (g_atomic_int_add (args->stop, 0) == 0)
      sum += call_sink_four ();
    g_free (args);
    return (void *) sum;
  }

  unsigned long start_continuous_worker (gint *ready, gint *stop) {
    LoopArgs *args = (LoopArgs *) g_malloc (sizeof (LoopArgs));
    args->iterations = 0;
    args->ready = ready;
    args->go = 0;
    args->stop = stop;
    unsigned long thread = 0;
    if (pthread_create (&thread, 0, continuous_worker, args) != 0) {
      g_free (args);
      return 0;
    }
    return thread;
  }

  void join_worker (unsigned long thread) {
    if (thread != 0)
      pthread_join (thread, 0);
  }
`,
      {
        __errno: ERRNO_LOCATION,
        pthread_create: Module.getGlobalExportByName("pthread_create"),
        pthread_join: Module.getGlobalExportByName("pthread_join"),
        sched_yield: Module.getGlobalExportByName("sched_yield"),
      },
    )
  : null!;
const qsort = new NativeFunction(libc.getExportByName("qsort"), "void", ["pointer", "size_t", "size_t", "pointer"]);
const compareInts = canCompileCModule ? new NativeFunction(cm.compare_ints, "int", ["pointer", "pointer"]) : null!;
const runFilteredWorkers = canCompileCModule ? new NativeFunction(cm.run_filtered_workers, "void", ["int", "int"]) : null!;
const callSinkFour = canCompileCModule ? new NativeFunction(cm.call_sink_four, "size_t", []) : null!;
const startContinuousWorker = canCompileCModule ? new NativeFunction(cm.start_continuous_worker, "ulong", ["pointer", "pointer"]) : null!;
const joinWorker = canCompileCModule ? new NativeFunction(cm.join_worker, "void", ["ulong"]) : null!;
const callSinkRange = canCompileCModule ? { base: cm.call_sink_four, end: cm.call_sink_four_end } : { base: NULL, end: NULL };
const callScaleMixed = canCompileCModule ? new NativeFunction(cm.call_scale_mixed, "double", []) : null!;
const callScaleMixedRange = canCompileCModule ? { base: cm.call_scale_mixed, end: cm.call_scale_mixed_end } : { base: NULL, end: NULL };

function sortTwo(): void {
  const values = Memory.alloc(8);
  values.writeS32(2);
  values.add(4).writeS32(1);
  qsort(values, 2, 4, cm.compare_ints);
}

function compareDirectly(): void {
  const values = Memory.alloc(8);
  compareInts(values, values.add(4));
}

describeWithCModule("NativeFilteredListener", () => {
  it("passes only calls from the given modules on, with their arguments, return value and errno", async () => {
    const entered: NativePointer[][] = [];
    const left: [unknown, number, number][] = [];
    const listener = new NativeFilteredListener(
      cm.compare_ints,
      [{ base: libc.base, end: libc.base.add(libc.size) }],
      2,
      (args, returnAddress) => {
        entered.push(args);
        return `call from ${Process.findModuleByAddress(returnAddress)?.name}`;
      },
      (state, returnValue, errno) => left.push([state, returnValue.toInt32(), errno]),
    );
    try {
      await untilHooked(sortTwo, () => entered.length > 0);
      entered.length = 0;
      left.length = 0;
      const before = listener.filteredCalls;

      compareDirectly();
      compareDirectly();
      sortTwo();

      expect(listener.filteredCalls - before).toBe(2);
      expect(entered).toHaveLength(1);
      expect(entered[0]).toHaveLength(2);
      expect(left).toEqual([[`call from ${LIBC}`, 1, 7]]);
    } finally {
      listener.detach();
    }
  });

  it("follows setRanges()", async () => {
    let entered = 0;
    const listener = new NativeFilteredListener(
      cm.compare_ints,
      [],
      0,
      () => {
        entered++;
        return undefined;
      },
      () => {},
    );
    try {
      await untilHooked(sortTwo, () => listener.filteredCalls > 0);
      expect(entered).toBe(0);
      expect(listener.filteredCalls).toBeGreaterThan(0);

      listener.setRanges([{ base: libc.base, end: libc.base.add(libc.size) }]);
      await waitUntil(() => entered > 0, "a call from the C library after setRanges()", sortTwo);
      expect(entered).toBeGreaterThan(0);
    } finally {
      listener.detach();
    }
  });

  it("counts filtered calls atomically across concurrent threads", async () => {
    const listener = new NativeFilteredListener(
      cm.sink_four,
      [],
      0,
      () => undefined,
      () => {},
    );
    try {
      await untilHooked(callSinkFour, () => listener.filteredCalls > 0);
      const before = listener.filteredCalls;
      const threads = 4;
      const iterations = 2500;
      runFilteredWorkers(threads, iterations);
      expect(listener.filteredCalls - before).toBe(threads * iterations);
    } finally {
      listener.detach();
    }
  });

  it("passes the exact argument count captured by on_enter when setArgCount() grows concurrently", async () => {
    const receivedLengths: number[] = [];
    const badArgs: string[] = [];
    let listener: NativeFilteredListener;
    listener = new NativeFilteredListener(
      cm.sink_four,
      [callSinkRange],
      1,
      (args) => {
        receivedLengths.push(args.length);
        for (let i = 0; i < args.length; i++) {
          if (!args[i].equals(ptr(0x100 + i))) badArgs.push(`arg[${i}]=${args[i]}`);
        }
        if (args.length === 1) listener.setArgCount(4);
        return undefined;
      },
      () => {},
    );
    try {
      await untilHooked(callSinkFour, () => receivedLengths.length > 0);
      callSinkFour();
      expect(receivedLengths[0]).toBe(1);
      expect(receivedLengths[receivedLengths.length - 1]).toBe(4);
      expect(badArgs).toEqual([]);
    } finally {
      listener.detach();
    }
  });

  it("handles concurrent setRanges(), setArgCount() and detach() while worker threads call the function", async () => {
    const badArgs: string[] = [];
    let entered = 0;
    const listener = new NativeFilteredListener(
      cm.sink_four,
      [callSinkRange],
      1,
      (args) => {
        entered++;
        for (let i = 0; i < args.length; i++) {
          if (!args[i].equals(ptr(0x100 + i))) badArgs.push(`arg[${i}]=${args[i]}`);
        }
        return undefined;
      },
      () => {},
    );
    const ready = Memory.alloc(4);
    const stop = Memory.alloc(4);
    ready.writeS32(0);
    stop.writeS32(0);
    const worker1 = startContinuousWorker(ready, stop);
    const worker2 = startContinuousWorker(ready, stop);
    try {
      await waitUntil(() => ready.readS32() >= 2, "both worker threads to start");
      for (let i = 0; i < 20; i++) {
        listener.setArgCount((i % 4) + 1);
        listener.setRanges(i % 2 === 0 ? [callSinkRange] : []);
        await sleepMilliseconds(2);
      }
      listener.setRanges([callSinkRange]);
      const enteredBefore = entered;
      await waitUntil(() => entered > enteredBefore, "a worker thread to enter the listener after the last setRanges()");
      // detach while workers are still calling the function, then verify idempotent detach
      listener.detach();
      listener.detach();
      await sleepMilliseconds(10);
    } finally {
      stop.writeS32(1);
      joinWorker(worker1);
      joinWorker(worker2);
      listener.detach();
    }
    expect(entered).toBeGreaterThan(0);
    expect(badArgs).toEqual([]);
  });

  (Process.arch === "arm64" ? it : it.skip)("passes the registers of the call on, by the names of Frida's CpuContext", async () => {
    const seen: unknown[][] = [];
    const listener = new NativeFilteredListener(
      cm.scale_mixed,
      [callScaleMixedRange],
      0,
      (_args, _returnAddress, sp, cpu) => {
        const context = cpuContextAt(cpu) as Arm64CpuContext;
        // the call's sp is above the stack address the CModule passes, which is in its own frame
        seen.push([context.x0.toInt32(), context.d0, context.s1, context.q0.byteLength, context.sp.compare(sp) > 0]);
        return "call";
      },
      (_state, _returnValue, _errno, cpu) => seen.push([(cpuContextAt(cpu) as Arm64CpuContext).d0]),
    );
    try {
      await untilHooked(callScaleMixed, () => seen.length > 1);

      expect(seen.slice(0, 2)).toEqual([[3, 1.5, 0.25, 16, true], [4.75]]);
      expect(cpuContextUnavailableReason()).toBeUndefined();
    } finally {
      listener.detach();
    }
  });

  (Process.arch === "arm64" ? it.skip : it)("reads no registers on other architectures", () => {
    expect(cpuContextUnavailableReason()).toBe(`the native caller filter passes them on only on arm64, not on ${Process.arch}`);
    expect(cpuContextAt(Memory.alloc(Process.pageSize))).toBeUndefined();
  });
});

export {};
