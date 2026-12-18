import { DEFAULT_HOOK_SETTINGS, SELF_TERMINATION_RECEIPT_TIMEOUT_MS } from "../shared/defaultValues";
import { isJsThread, runOnJsThread } from "../shared/jsThread";
import { logger } from "../shared/logger";
import { CURRENT_PLATFORM } from "../shared/platform";
import { HookStackTrace, PlatformStackTrace } from "../shared/platformStackTrace";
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
}

// Filters in native code: a forked child has no thread that could release the JS lock, so entering JS there can hang it.
const SOURCE = `
#include <gum/guminterceptor.h>

typedef struct {
  gint32 id;
  gint32 own_pid;
  gint32 pid_arg;
  gint32 signal_arg;
  guint32 signals;
} Terminator;

extern int getpid (void);
extern void frooky_terminate (gint id, gint value, gpointer return_address, gpointer fp, gpointer sp);

void on_enter (GumInvocationContext * ic) {
  Terminator * t = GUM_IC_GET_FUNC_DATA (ic, Terminator *);
  gpointer fp;
  gint32 value;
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
  frooky_terminate (t->id, value, gum_invocation_context_get_return_address (ic), fp, &value);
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
const RECEIPT_POLL_SECONDS = 0.002;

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
export function framePointerFrames(returnAddress: NativePointer, fp: NativePointer): NativePointer[] {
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
  const { stackTrace, deliver, terminators = libcTerminators(), receiptTimeoutMs = SELF_TERMINATION_RECEIPT_TIMEOUT_MS } = options;
  // One call leads to others, e.g. raise() to tgkill() and exit() to _exit(); a handled signal can be sent repeatedly.
  const reported = new Set<string>();

  const onTerminate = (id: number, value: number, returnAddress: NativePointer, fp: NativePointer, sp: NativePointer): void => {
    try {
      const { name, pidArg, signalArg } = terminators[id];
      const key = signalArg === undefined ? "exit" : SIGNAL_NAMES[value];
      if (reported.has(key)) return;
      reported.add(key);
      const args = signalArg === undefined ? [value] : [...(pidArg === undefined ? [] : [Process.id]), key];
      const report = { call: `${name}(${args.join(", ")})`, ...captureStack(stackTrace, returnAddress, fp, sp) };

      let received = false;
      const send = () => {
        try {
          deliver(report, () => (received = true));
        } catch (_) {
          received = true;
        }
      };
      if (isJsThread()) {
        send();
        return;
      }
      runOnJsThread(send);
      const deadline = Date.now() + receiptTimeoutMs;
      // Thread.sleep() releases the JS lock, so the JS thread can send the report and get the receipt.
      while (!received && Date.now() < deadline) Thread.sleep(RECEIPT_POLL_SECONDS);
    } catch (_) {
      // Must never keep the app from ending.
    }
  };

  const callback = new NativeCallback(onTerminate, "void", ["int", "int", "pointer", "pointer", "pointer"]);
  const listeners: InvocationListener[] = [];
  // Keeps alive what native code still uses.
  const retained: unknown[] = [callback];
  try {
    const cm = new CModule(SOURCE, { frooky_terminate: callback, getpid: Module.getGlobalExportByName("getpid") });
    retained.push(cm);
    terminators.forEach(({ name, address, pidArg, signalArg }, id) => {
      const data = Memory.alloc(20);
      [id, Process.id, pidArg ?? -1, signalArg ?? -1].forEach((field, i) => data.add(i * 4).writeS32(field));
      data.add(16).writeU32(SIGNAL_MASK);
      retained.push(data);
      try {
        listeners.push(Interceptor.attach(address, { onEnter: cm.on_enter as any }, data));
      } catch (e) {
        logger.debug(`Can't watch ${name}() for the app ending itself: ${e}`);
      }
    });
  } catch (e) {
    logger.debug(`Can't watch for the app ending itself: ${e}`);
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
