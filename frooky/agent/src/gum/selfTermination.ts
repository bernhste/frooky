import { DEFAULT_HOOK_SETTINGS, SELF_TERMINATION_RECEIPT_TIMEOUT_MS } from "../shared/defaultValues";
import { isJsThread, runOnJsThread } from "../shared/jsThread";
import { logger } from "../shared/logger";
import { CURRENT_PLATFORM } from "../shared/platform";
import type { HookStackTrace, PlatformStackTrace } from "../shared/platformStackTrace";
import { cModuleUnavailableReason, compileCModule } from "./cModule";
import { formatNativeFrame } from "./nativeStackTrace";
import { detectUnsafeContext, findLibcFunction } from "./unsafeContext";

export interface SelfTerminationReport extends HookStackTrace {
  call: string;
}

export interface Terminator {
  name: string;
  address: NativePointer;
  // Argument indexes; a function without `signalArg` ends the process whatever its arguments are.
  pidArg?: number;
  signalArg?: number;
}

export interface SelfTerminationOptions {
  stackTrace: PlatformStackTrace;
  // Runs on Frida's JS thread. The call that ends the process goes on once `received` is called.
  deliver: (report: SelfTerminationReport, received: () => void) => void;
  terminators?: Terminator[];
  receiptTimeoutMs?: number;
  // Filters and waits in JS, where CModule can't compile.
  inJs?: boolean;
}

type ReportCall = (
  terminator: Terminator,
  value: number,
  returnAddress: NativePointer,
  fp: NativePointer,
  sp: NativePointer,
) => SelfTerminationReport | undefined;

type Watch = Required<Pick<SelfTerminationOptions, "deliver" | "terminators" | "receiptTimeoutMs">> & { reportCall: ReportCall };

// Filters in native code: a forked child has no thread that could release the JS lock, so entering JS there can hang it.
const SOURCE = `
#include <glib.h>
#include <gum/guminterceptor.h>

typedef struct {
  gint64 timeout_us;
  gint32 id;
  gint32 own_pid;
  gint32 pid_arg;
  gint32 signal_arg;
  guint32 signals;
} Terminator;

extern int getpid (void);
extern gint * frooky_terminate (gint id, gint value, gpointer return_address, gpointer fp, gpointer sp);

void mark_received (gint * received) {
  g_atomic_int_add (received, 1);
}

void on_enter (GumInvocationContext * ic) {
  Terminator * t = GUM_IC_GET_FUNC_DATA (ic, Terminator *);
  gpointer fp;
  gint32 value;
  gint * received;
  gint64 deadline;
  if (getpid () != t->own_pid)
    return;
  if (t->pid_arg >= 0) {
    gint32 pid = (gint32) (gsize) gum_invocation_context_get_nth_argument (ic, t->pid_arg);
    if (pid != t->own_pid && pid != 0 && pid != -1)
      return;
  }
  value = (gint32) (gsize) gum_invocation_context_get_nth_argument (ic, t->signal_arg >= 0 ? t->signal_arg : 0);
  if (t->signal_arg >= 0 && (value < 1 || value > 31 || (t->signals & (1u << value)) == 0))
    return;
#if defined (__aarch64__)
  fp = (gpointer) ic->cpu_context->fp;
#else
  fp = (gpointer) ic->cpu_context->rbp;
#endif
  /* Wait in C after leaving JS: Frida attaches timers scheduled in a NativeCallback only when its JS scope exits. */
  received = frooky_terminate (t->id, value, gum_invocation_context_get_return_address (ic), fp, &value);
  if (received == NULL)
    return;
  deadline = g_get_monotonic_time () + t->timeout_us;
  while (g_atomic_int_add (received, 0) == 0 && g_get_monotonic_time () < deadline)
    g_usleep (2000);
}
`;

const SIGNAL_NAMES: Record<number, string> = {
  2: "SIGINT",
  4: "SIGILL",
  5: "SIGTRAP",
  6: "SIGABRT",
  [CURRENT_PLATFORM === "ios" ? 10 : 7]: "SIGBUS",
  8: "SIGFPE",
  9: "SIGKILL",
  11: "SIGSEGV",
  15: "SIGTERM",
};
const SIGNAL_MASK = Object.keys(SIGNAL_NAMES).reduce((mask, signal) => mask | (1 << Number(signal)), 0);

const ART_MODULE = /^libart\.so$|\.oat$/;
const MAX_FRAMES = 10;
const MAX_FRAME_SIZE = 1024 * 1024;

function libcTerminators(): Terminator[] {
  const candidates: (Omit<Terminator, "address"> & { address?: NativePointer | null })[] = [
    { name: "kill", pidArg: 0, signalArg: 1 },
    { name: "tgkill", pidArg: 0, signalArg: 2 },
    { name: "raise", signalArg: 0 },
    { name: "exit" },
    { name: "_exit" },
    { name: "_Exit" },
    { name: "quick_exit" },
  ];
  const seen = new Set<string>();
  return candidates
    .map((candidate) => ({ ...candidate, address: findLibcFunction(candidate.name) }))
    .filter((terminator): terminator is Terminator => {
      const key = terminator.address?.toString();
      if (key === undefined || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

// Thread.backtrace() needs Frida's CpuContext, which a CModule listener can't pass on.
function framePointerFrames(returnAddress: NativePointer, fp: NativePointer): NativePointer[] {
  const frames = [returnAddress.strip()];
  let current = fp;
  try {
    while (frames.length < MAX_FRAMES && !current.isNull() && current.and(7).isNull()) {
      const caller = current.add(Process.pointerSize).readPointer().strip();
      if (Process.findModuleByAddress(caller) === null) break;
      if (!caller.equals(frames[frames.length - 1])) frames.push(caller);
      const next = current.readPointer();
      if (next.compare(current) <= 0 || next.sub(current).compare(MAX_FRAME_SIZE) > 0) break;
      current = next;
    }
  } catch (_) {
    // The register held no frame pointer.
  }
  return frames;
}

function captureStack(stackTrace: PlatformStackTrace, returnAddress: NativePointer, fp: NativePointer, sp: NativePointer): HookStackTrace {
  const unsafeContext = detectUnsafeContext({ sp } as unknown as CpuContext);
  if (unsafeContext === "signal-stack" || unsafeContext === "low-stack") {
    return { javaStackTrace: [], nativeStackTrace: [], skipped: unsafeContext };
  }
  // Frames of ART only lead to the Java stack, and the first symbol lookup takes ~400 ms.
  const nativeStackTrace = framePointerFrames(returnAddress, fp)
    .filter((address) => !ART_MODULE.test(Process.findModuleByAddress(address)?.name ?? ""))
    .map(formatNativeFrame);
  if (unsafeContext === "before-ready") return { javaStackTrace: [], nativeStackTrace, skipped: unsafeContext };
  const settings = { ...DEFAULT_HOOK_SETTINGS, javaStackTrace: true, maxStackFrames: MAX_FRAMES };
  return { ...stackTrace.build(settings, { unsafeContext, filterCallers: false }), nativeStackTrace };
}

export function watchSelfTermination(options: SelfTerminationOptions): { detach(): void } {
  const {
    stackTrace,
    deliver,
    terminators = libcTerminators(),
    receiptTimeoutMs = SELF_TERMINATION_RECEIPT_TIMEOUT_MS,
    inJs = cModuleUnavailableReason() !== undefined,
  } = options;
  // One call leads to others, e.g. raise() to tgkill() and exit() to _exit(); a handled signal can be sent repeatedly.
  const reported = new Set<string>();
  const reportCall: ReportCall = ({ name, pidArg, signalArg }, value, returnAddress, fp, sp) => {
    const key = signalArg === undefined ? "exit" : SIGNAL_NAMES[value];
    if (reported.has(key)) return undefined;
    reported.add(key);
    const args = signalArg === undefined ? [value] : [...(pidArg === undefined ? [] : [Process.id]), key];
    return { call: `${name}(${args.join(", ")})`, ...captureStack(stackTrace, returnAddress, fp, sp) };
  };
  const watch = { deliver, terminators, receiptTimeoutMs, reportCall };
  return inJs ? watchInJs(watch) : watchInNativeCode(watch);
}

const RECEIPT_POLL_SECONDS = 0.002;

// Needs no protection for forked children: the sandbox of a jailed iOS device forbids fork().
function watchInJs({ deliver, terminators, receiptTimeoutMs, reportCall }: Watch): { detach(): void } {
  const deliveries: (() => void)[] = [];
  // Frida starts a timer when the JS scope that set it exits. onEnter() waits in its own, so a nested scope sets the timer.
  const startDeliveries = new NativeCallback(
    () => {
      for (const delivery of deliveries.splice(0)) runOnJsThread(delivery);
    },
    "void",
    [],
  );
  const enterNestedScope = new NativeFunction(startDeliveries, "void", []);

  const deliverAndWait = (report: SelfTerminationReport) => {
    let received = false;
    deliveries.push(() => {
      try {
        deliver(report, () => (received = true));
      } catch (_) {
        received = true;
      }
    });
    enterNestedScope();
    const deadline = Date.now() + receiptTimeoutMs;
    // Thread.sleep() releases the JS lock, which the JS thread needs for the delivery.
    while (!received && Date.now() < deadline) Thread.sleep(RECEIPT_POLL_SECONDS);
  };

  const listeners: InvocationListener[] = [];
  for (const terminator of terminators) {
    const { name, address, pidArg, signalArg } = terminator;
    try {
      listeners.push(
        Interceptor.attach(address, {
          onEnter(args) {
            try {
              if (pidArg !== undefined && ![Process.id, 0, -1].includes(args[pidArg].toInt32())) return;
              const value = args[signalArg ?? 0].toInt32();
              if (signalArg !== undefined && !(value in SIGNAL_NAMES)) return;
              const { fp, rbp, sp } = this.context as unknown as Record<string, NativePointer>;
              const report = reportCall(terminator, value, this.returnAddress, fp ?? rbp, sp);
              if (!report) return;
              if (isJsThread() || receiptTimeoutMs <= 0) deliver(report, () => {});
              else deliverAndWait(report);
            } catch (_) {
              // Must never keep the app from ending.
            }
          },
        }),
      );
    } catch (e) {
      logger.debug(`Can't watch ${name}() for the app ending itself: ${e}`);
    }
  }
  return {
    detach() {
      listeners.splice(0).forEach((listener) => listener.detach());
      retainedForever.push(startDeliveries);
    },
  };
}

function watchInNativeCode({ deliver, terminators, receiptTimeoutMs, reportCall }: Watch): { detach(): void } {
  const timeoutUs = Math.max(0, Math.round(receiptTimeoutMs * 1000));
  let markReceived: (ptr: NativePointer) => void = (ptr) => {
    ptr.writeS32(1);
  };

  const onTerminate = (id: number, value: number, returnAddress: NativePointer, fp: NativePointer, sp: NativePointer): NativePointer => {
    try {
      const report = reportCall(terminators[id], value, returnAddress, fp, sp);
      if (!report) return NULL;
      if (isJsThread() || timeoutUs === 0) {
        deliver(report, () => {});
        return NULL;
      }
      const received = Memory.alloc(4);
      retained.push(received);
      runOnJsThread(() => {
        try {
          deliver(report, () => markReceived(received));
        } catch (_) {
          markReceived(received);
        }
      });
      return received;
    } catch (_) {
      // Must never keep the app from ending.
      return NULL;
    }
  };

  const callback = new NativeCallback(onTerminate, "pointer", ["int", "int", "pointer", "pointer", "pointer"]);
  const listeners: InvocationListener[] = [];
  // Keeps alive what native code still uses.
  const retained: unknown[] = [callback];
  try {
    const cm = compileCModule(SOURCE, { frooky_terminate: callback, getpid: Module.getGlobalExportByName("getpid") });
    retained.push(cm);
    markReceived = new NativeFunction(cm.mark_received, "void", ["pointer"]);
    terminators.forEach(({ name, address, pidArg, signalArg }, id) => {
      const data = Memory.alloc(32);
      data.writeS64(timeoutUs);
      [id, Process.id, pidArg ?? -1, signalArg ?? -1].forEach((field, i) => data.add(8 + i * 4).writeS32(field));
      data.add(24).writeU32(SIGNAL_MASK);
      retained.push(data);
      try {
        listeners.push(Interceptor.attach(address, { onEnter: cm.on_enter }, data));
      } catch (e) {
        logger.debug(`Can't watch ${name}() for the app ending itself: ${e}`);
      }
    });
  } catch (e) {
    // Not watched in JS instead: where code signing is optional an app can fork, and entering JS can hang the child.
    logger.warn(`Can't report the app ending itself: ${e}`);
  }
  return {
    detach() {
      listeners.splice(0).forEach((listener) => listener.detach());
      retainedForever.push(...retained.splice(0));
    },
  };
}

// Threads may still be in on_enter after the listeners are detached.
const retainedForever: unknown[] = [];
