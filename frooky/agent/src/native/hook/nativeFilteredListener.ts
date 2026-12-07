import { logger } from "../../shared/logger";

// Drops the calls of a hooked function whose return address is outside the callerFilter's modules in native
// code, before Frida enters the JS runtime: on a hot function like malloc that is ~0.2 µs per call instead of
// ~2 µs per JS callback. Calls from inside the modules are passed on to JS with the address of the call's
// registers (GumCpuContext), which cpuContextAt() reads by name on arm64. Frida's own CpuContext isn't there:
// no native stack traces, see NativeHookManager and FunctionListeners.
const SOURCE = `
#include <glib.h>
#include <gum/guminterceptor.h>

typedef struct {
  guint64 filtered;
  gpointer * ranges; /* count, then a start and end per module */
  guint id;
  guint n_args;
} Filter;

extern guint frooky_enter (guint id, gpointer * args, guint n_args, gpointer return_address, gpointer sp, GumCpuContext * cpu);
extern void frooky_leave (guint call_id, gpointer return_value, gint system_error, GumCpuContext * cpu);

#define FROOKY_OFFSET(member) ((guint32) (gsize) &((GumCpuContext *) 0)->member)

/* where cpuContextAt() finds the registers: sp, pc, x0, fp, lr, the first vector register and their count;
   the vector registers follow lr, which spares naming them (q or v, depending on the Frida version) */
void get_cpu_layout (guint32 * out) {
#if defined (__aarch64__)
  out[0] = FROOKY_OFFSET (sp);
  out[1] = FROOKY_OFFSET (pc);
  out[2] = FROOKY_OFFSET (x);
  out[3] = FROOKY_OFFSET (fp);
  out[4] = FROOKY_OFFSET (lr);
  out[5] = FROOKY_OFFSET (lr) + sizeof (guint64);
  out[6] = (guint32) ((sizeof (GumCpuContext) - out[5]) / 16);
#else
  out[6] = 0;
#endif
}

static gpointer * load_ranges (Filter * f) {
#if !defined (__TINYC__)
  return __atomic_load_n (&f->ranges, __ATOMIC_ACQUIRE);
#elif defined (__aarch64__)
  gpointer * r = *(gpointer * volatile *) &f->ranges;
  __asm__ __volatile__ ("dmb ishld" : : : "memory");
  return r;
#elif defined (__x86_64__) || defined (__i386__)
  gpointer * r = *(gpointer * volatile *) &f->ranges;
  __asm__ __volatile__ ("" : : : "memory");
  return r;
#else
  return (gpointer *) g_atomic_pointer_add (&f->ranges, 0);
#endif
}

void set_ranges (Filter * f, gpointer * ranges) {
#if !defined (__TINYC__)
  __atomic_store_n (&f->ranges, ranges, __ATOMIC_RELEASE);
#elif defined (__aarch64__)
  __asm__ __volatile__ ("dmb ish" : : : "memory");
  *(gpointer * volatile *) &f->ranges = ranges;
#elif defined (__x86_64__) || defined (__i386__)
  __asm__ __volatile__ ("" : : : "memory");
  *(gpointer * volatile *) &f->ranges = ranges;
#else
  g_atomic_pointer_add (&f->ranges, 0);
  *(gpointer * volatile *) &f->ranges = ranges;
  g_atomic_pointer_add (&f->ranges, 0);
#endif
}

static guint load_n_args (Filter * f) {
#if !defined (__TINYC__)
  return __atomic_load_n (&f->n_args, __ATOMIC_RELAXED);
#else
  return *(volatile guint *) &f->n_args;
#endif
}

void set_n_args (Filter * f, guint n_args) {
#if !defined (__TINYC__)
  __atomic_store_n (&f->n_args, n_args, __ATOMIC_RELAXED);
#else
  *(volatile guint *) &f->n_args = n_args;
#endif
}

static void inc_filtered (Filter * f) {
#if !defined (__TINYC__)
  __atomic_fetch_add (&f->filtered, 1, __ATOMIC_RELAXED);
#elif defined (__aarch64__) || defined (__x86_64__)
  g_atomic_pointer_add (&f->filtered, 1);
#else
  if ((guint32) g_atomic_int_add ((gint *) &f->filtered, 1) == 0xffffffffu)
    g_atomic_int_add (((gint *) &f->filtered) + 1, 1);
#endif
}

guint64 get_filtered (Filter * f) {
#if !defined (__TINYC__)
  return __atomic_load_n (&f->filtered, __ATOMIC_RELAXED);
#elif defined (__aarch64__) || defined (__x86_64__)
  return (guint64) g_atomic_pointer_add (&f->filtered, 0);
#else
  guint32 hi, lo, hi2;
  do {
    hi = (guint32) g_atomic_int_add (((gint *) &f->filtered) + 1, 0);
    lo = (guint32) g_atomic_int_add ((gint *) &f->filtered, 0);
    hi2 = (guint32) g_atomic_int_add (((gint *) &f->filtered) + 1, 0);
  } while (hi != hi2);
  return ((guint64) hi << 32) | lo;
#endif
}

void on_enter (GumInvocationContext * ic) {
  Filter * f = GUM_IC_GET_FUNC_DATA (ic, Filter *);
  guint * call_id = GUM_IC_GET_INVOCATION_DATA (ic, guint);
  gpointer ra = gum_invocation_context_get_return_address (ic);
  gpointer * r = load_ranges (f);
  gsize n = (gsize) r[0];
  *call_id = 0;
  for (gsize i = 0; i != n; i++) {
    if (ra >= r[1 + 2 * i] && ra < r[2 + 2 * i]) {
      gpointer args[16];
      guint n_args = load_n_args (f);
      if (n_args > 16)
        n_args = 16;
      for (guint j = 0; j != n_args; j++)
        args[j] = gum_invocation_context_get_nth_argument (ic, j);
      /* args is on this thread's stack, just below the call's */
      *call_id = frooky_enter (f->id, args, n_args, ra, args, ic->cpu_context);
      return;
    }
  }
  inc_filtered (f);
}

void on_leave (GumInvocationContext * ic) {
  guint call_id = *GUM_IC_GET_INVOCATION_DATA (ic, guint);
  if (call_id != 0)
    frooky_leave (call_id, gum_invocation_context_get_return_value (ic), ic->system_error, ic->cpu_context);
}
`;

// the most arguments the CModule passes on, see `args` in SOURCE
export const MAX_FILTERED_ARGS = 16;

// Filter in SOURCE: `filtered` first, so the layout is the same on 32 and 64 bit apart from the pointer size
const ID_OFFSET = 8 + Process.pointerSize;
const FILTER_SIZE = 16 + Process.pointerSize;

export type ModuleRange = { base: NativePointer; end: NativePointer };

// Called for a call that passed the native filter: the state to pass to onLeave, or undefined to skip it.
// `sp` is a stack address of the calling thread, for the unsafe context checks. `cpu` is the call's
// GumCpuContext, valid only during the handler, see cpuContextAt().
type EnterHandler = (args: NativePointer[], returnAddress: NativePointer, sp: NativePointer, cpu: NativePointer) => unknown;
type LeaveHandler = (state: unknown, returnValue: NativePointer, errno: number, cpu: NativePointer) => void;

type CompiledModule = {
  cm: CModule;
  callbacks: NativeCallback<any, any>[];
  setRanges: NativeFunction<void, [NativePointer, NativePointer]>;
  setArgCount: NativeFunction<void, [NativePointer, number]>;
  getFiltered: NativeFunction<UInt64, [NativePointer]>;
  // the prototype of cpuContextAt()'s objects, null where frooky can't read the registers
  cpuContextPrototype: object | null;
};

const handlers = new Map<number, { enter: EnterHandler; leave: LeaveHandler }>();
// the calls between onEnter and onLeave, by call id. A call that never returns (longjmp) leaves its entry.
const callStates = new Map<number, { leave: LeaveHandler; state: unknown }>();
// Filter structs and range tables of detached listeners: threads already inside on_enter may still read them
const retiredAllocations: NativePointer[] = [];
let nextHandlerId = 1;
let nextCallId = 1;

let compiled: CompiledModule | undefined;
// e.g. a CModule compiler error, rethrown instead of compiling again for every hook
let compileError: unknown;

function compile(): CompiledModule {
  if (compiled) return compiled;
  if (compileError !== undefined) throw compileError;
  const enter = new NativeCallback(
    (id: number, args: NativePointer, argCount: number, returnAddress: NativePointer, sp: NativePointer, cpu: NativePointer): number => {
      const handler = handlers.get(id);
      if (!handler) return 0;
      try {
        const argValues: NativePointer[] = [];
        for (let i = 0; i < argCount; i++) argValues.push(args.add(i * Process.pointerSize).readPointer());
        const state = handler.enter(argValues, returnAddress, sp, cpu);
        if (state === undefined) return 0;
        const callId = nextCallId;
        // 0 means "no call" in the CModule
        nextCallId = nextCallId >= 0xffffffff ? 1 : nextCallId + 1;
        callStates.set(callId, { leave: handler.leave, state });
        return callId;
      } catch (e) {
        logger.error(`Error in a native caller filter's onEnter: ${e}`);
        return 0;
      }
    },
    "uint",
    ["uint", "pointer", "uint", "pointer", "pointer", "pointer"],
  );
  const leave = new NativeCallback(
    (callId: number, returnValue: NativePointer, errno: number, cpu: NativePointer): void => {
      const call = callStates.get(callId);
      if (!call) return;
      callStates.delete(callId);
      try {
        call.leave(call.state, returnValue, errno, cpu);
      } catch (e) {
        logger.error(`Error in a native caller filter's onLeave: ${e}`);
      }
    },
    "void",
    ["uint", "pointer", "int", "pointer"],
  );
  let cm: CModule;
  try {
    cm = new CModule(SOURCE, { frooky_enter: enter, frooky_leave: leave });
  } catch (e) {
    compileError = e;
    throw e;
  }
  // the callbacks must live as long as the CModule
  compiled = {
    cm,
    callbacks: [enter, leave],
    setRanges: new NativeFunction(cm.set_ranges, "void", ["pointer", "pointer"]),
    setArgCount: new NativeFunction(cm.set_n_args, "void", ["pointer", "uint"]),
    getFiltered: new NativeFunction(cm.get_filtered, "uint64", ["pointer"]),
    cpuContextPrototype: cpuContextPrototype(new NativeFunction(cm.get_cpu_layout, "void", ["pointer"])),
  };
  return compiled;
}

// arm64 passes 8 float/double arguments in v0-v7
const MIN_VECTOR_REGISTERS = 8;
const VECTOR_REGISTER_SIZE = 16;

// The getters of the registers Frida's Arm64CpuContext has, reading `this.handle`, a GumCpuContext: x0-x28, fp, lr,
// sp and pc as NativePointers, and of each vector register q<n> as an ArrayBuffer, d<n> and s<n> as numbers, like
// Frida's. Null on other architectures, or if the layout has fewer vector registers than arm64 passes arguments in.
function cpuContextPrototype(getLayout: NativeFunction<void, [NativePointer]>): object | null {
  if (Process.arch !== "arm64") return null;
  const layout = Memory.alloc(7 * 4);
  getLayout(layout);
  const [sp, pc, x0, fp, lr, v0, vectorCount] = [0, 1, 2, 3, 4, 5, 6].map((i) => layout.add(i * 4).readU32());
  if (vectorCount < MIN_VECTOR_REGISTERS) return null;
  const prototype = {};
  const define = (name: string, read: (handle: NativePointer) => unknown) =>
    Object.defineProperty(prototype, name, {
      get(this: { handle: NativePointer }) {
        return read(this.handle);
      },
    });
  const pointerAt = (offset: number) => (handle: NativePointer) => handle.add(offset).readPointer();
  define("sp", pointerAt(sp));
  define("pc", pointerAt(pc));
  define("fp", pointerAt(fp));
  define("lr", pointerAt(lr));
  for (let i = 0; i < 29; i++) define(`x${i}`, pointerAt(x0 + i * 8));
  for (let i = 0; i < vectorCount; i++) {
    const offset = v0 + i * VECTOR_REGISTER_SIZE;
    define(`q${i}`, (handle) => handle.add(offset).readByteArray(VECTOR_REGISTER_SIZE));
    define(`d${i}`, (handle) => handle.add(offset).readDouble());
    define(`s${i}`, (handle) => handle.add(offset).readFloat());
  }
  return prototype;
}

// Why cpuContextAt() can't read the registers of a call, or undefined if it can or the CModule doesn't compile,
// which the NativeFilteredListener reports itself
export function cpuContextUnavailableReason(): string | undefined {
  if (Process.arch !== "arm64") return `the native caller filter passes them on only on arm64, not on ${Process.arch}`;
  let prototype: object | null;
  try {
    prototype = compile().cpuContextPrototype;
  } catch {
    return undefined;
  }
  return prototype === null ? "the native caller filter doesn't know where Frida keeps them" : undefined;
}

// The registers of a call at `cpu`, the GumCpuContext a NativeFilteredListener's handler gets, by the names of
// Frida's CpuContext, or undefined where cpuContextUnavailableReason() tells why not. Read them during the handler:
// the GumCpuContext is on the stack of the call.
export function cpuContextAt(cpu: NativePointer): CpuContext | undefined {
  const prototype = compiled?.cpuContextPrototype;
  if (!prototype || cpu.isNull()) return undefined;
  const context = Object.create(prototype) as { handle: NativePointer };
  context.handle = cpu;
  return context as unknown as CpuContext;
}

// Compiles the CModule, if it isn't compiled yet. The compiler maps and unmaps memory for the code, so it must run
// before `mmap` or `munmap` are hooked: compiling with a hook on them, on the app's thread that installs the hooks
// of a spawned app, hangs the app. A compiler error is kept for the first NativeFilteredListener.
export function compileFilteredListener(): void {
  try {
    compile();
  } catch (e) {
    logger.debug(`The native caller filter doesn't compile: ${e}`);
  }
}

// An Interceptor listener on `address` whose callerFilter runs in native code, see SOURCE
export class NativeFilteredListener {
  readonly listener: InvocationListener;
  private readonly compiled: CompiledModule;
  private readonly data: NativePointer;
  private readonly id: number;
  // every table written: a thread in on_enter can still read an earlier one
  private readonly tables: NativePointer[] = [];
  private detached = false;

  // Throws if the CModule doesn't compile or the Interceptor can't hook `address`
  constructor(address: NativePointer, ranges: ModuleRange[], argCount: number, enter: EnterHandler, leave: LeaveHandler) {
    this.compiled = compile();
    this.id = nextHandlerId++;
    this.data = Memory.alloc(FILTER_SIZE);
    this.data.add(ID_OFFSET).writeU32(this.id);
    this.setArgCount(argCount);
    this.setRanges(ranges);
    handlers.set(this.id, { enter, leave });
    try {
      this.listener = Interceptor.attach(address, { onEnter: this.compiled.cm.on_enter, onLeave: this.compiled.cm.on_leave }, this.data);
    } catch (e) {
      handlers.delete(this.id);
      throw e;
    }
  }

  // how many calls the native filter dropped so far
  get filteredCalls(): number {
    return this.compiled.getFiltered(this.data).toNumber();
  }

  setArgCount(argCount: number): void {
    this.compiled.setArgCount(this.data, Math.min(Math.max(argCount, 0), MAX_FILTERED_ARGS));
  }

  // Replaces the modules whose calls are passed on with release/acquire ordering so on_enter sees every entry
  // written to the new table once it observes the new pointer.
  setRanges(ranges: ModuleRange[]): void {
    const table = Memory.alloc((1 + 2 * ranges.length) * Process.pointerSize);
    table.writePointer(ptr(ranges.length));
    ranges.forEach((range, i) => {
      table.add((1 + 2 * i) * Process.pointerSize).writePointer(range.base);
      table.add((2 + 2 * i) * Process.pointerSize).writePointer(range.end);
    });
    if (this.detached) retiredAllocations.push(table);
    else this.tables.push(table);
    this.compiled.setRanges(this.data, table);
  }

  detach(): void {
    if (this.detached) return;
    this.detached = true;
    retiredAllocations.push(this.data, ...this.tables);
    this.tables.length = 0;
    this.listener.detach();
    // without it, a listener with the same CModule callbacks attached to the same function before Frida
    // commits the detach never runs
    Interceptor.flush();
    // a call between onEnter and onLeave still finishes: its state keeps its leave handler
    handlers.delete(this.id);
  }
}
