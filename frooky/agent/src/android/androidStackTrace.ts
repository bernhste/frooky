import Java from "frida-java-bridge";
import { nativeStackFrames } from "../gum/nativeStackTrace";
import type { CallerFilter, HookSettings } from "../shared/frookySettings";
import type { HookStackTrace, PlatformStackTrace, StackTraceRequest } from "../shared/platformStackTrace";
import { compileCallerFilter } from "../shared/hook/callerFilter";
import { enterHookCode, leaveHookCode } from "../shared/hook/hookCodeGuard";
import { FilterMismatchError } from "../shared/utils";
import { hasMatchingCaller } from "./javaCallerFilter";
import { captureThrowable, stackMethods, stackTraceText } from "./jni";

// The stack as `Throwable.printStackTrace()` writes it, one `<class>.<method>(<file>:<line>)` per frame, innermost first.
// Reading it as one text takes one call into Java, its elements take several calls for each frame.
type JavaStack = { throwable: NativePointer; frames: string[] };

const FRAME_SEPARATOR = "\n\tat ";
const FRAME_WITH_LINE = /^([^(]+)\((?:Unknown Source|(.*)):(\d+)\)$/s;

// Frames whose text leaves out the file or the line, e.g. `(Native Method)`. Both are the same for every call.
const MAX_CACHED_FRAMES = 10_000;
const elementFrameCache = new Map<string, string>();

// Stacks that are captured but not read yet, each a global reference, of which Android allows ~50,000 per app.
const MAX_UNREAD_STACKS = 2000;
const unreadStacks = new Set<number>();
let lastStackNumber = 0;

let javaWalkReady = false;

export function formatStackTraceElement(element: Java.Wrapper): string {
  const className: string = element.getClassName();
  const methodName: string = element.getMethodName();
  const fileName: string = element.getFileName() ?? "";
  const lineNumber: number = element.getLineNumber();
  return `${className}.${methodName} (${fileName}:${lineNumber})`;
}

export function readJavaStack(throwable: NativePointer): JavaStack {
  return { throwable, frames: stackTraceText(throwable).trimEnd().split(FRAME_SEPARATOR).slice(1) };
}

// Uses Java.vm.perform(), not Java.perform(), which queues until the app's class loader is set.
function withJavaVm<T>(fn: () => T): T | undefined {
  let result: T | undefined;
  try {
    Java.vm.perform(() => (result = fn()));
  } catch (_) {}
  return result;
}

// The caller must be attached to the VM.
function captureJavaStack(): NativePointer | undefined {
  const throwable = withJavaVm(captureThrowable);
  if (throwable) javaWalkReady = true;
  return throwable;
}

function release(throwable: NativePointer): void {
  withJavaVm(() => Java.vm.getEnv().deleteGlobalRef(throwable));
}

// The last stack captured so far. While an older one is unread, the methods on it must stay in memory, also unhooked ones.
export function currentStackNumber(): number {
  return lastStackNumber;
}

export function areStacksRead(upTo: number): boolean {
  const oldest = unreadStacks.values().next();
  return oldest.done === true || oldest.value > upTo;
}

// Reads the frames only when the event is sent, as their text takes much longer than capturing the stack. Meanwhile the
// Java code that writes it runs without the JavaScript lock, and the app's thread doesn't wait for it.
function readLater(throwable: NativePointer, limit: number, rest: Omit<HookStackTrace, "javaStackTrace">): HookStackTrace {
  const stackNumber = ++lastStackNumber;
  unreadStacks.add(stackNumber);
  const discard = () => {
    if (unreadStacks.delete(stackNumber)) release(throwable);
  };
  let frames: string[] | undefined;
  const stackTrace: HookStackTrace = {
    get javaStackTrace() {
      if (!frames) {
        // A hook on a method that reads the stack would otherwise create another event for every event it sends.
        const tid = enterHookCode();
        try {
          frames = withJavaVm(() => formatJavaFrames(readJavaStack(throwable), limit)) ?? [];
        } finally {
          if (tid !== undefined) leaveHookCode(tid);
        }
        discard();
        Script.unbindWeak(weakRef);
      }
      return frames;
    },
    ...rest,
  };
  // An event can also be dropped before it is sent.
  const weakRef = Script.bindWeak(stackTrace, discard);
  return stackTrace;
}

export function formatJavaFrames({ throwable, frames }: JavaStack, limit: number): string[] {
  let elements: Java.Wrapper[] | undefined;
  return frames.slice(0, limit).map((frame, i) => {
    const [, method, fileName = "", line] = FRAME_WITH_LINE.exec(frame) ?? [];
    if (line !== undefined) return `${method} (${fileName}:${line})`;
    let formatted = elementFrameCache.get(frame);
    if (formatted === undefined) {
      Java.vm.perform(() => {
        elements ??= Java.cast(throwable, Java.use("java.lang.Throwable")).getStackTrace() as Java.Wrapper[];
        formatted = formatStackTraceElement(elements[i]);
      });
      if (elementFrameCache.size >= MAX_CACHED_FRAMES) elementFrameCache.clear();
      elementFrameCache.set(frame, formatted!);
    }
    return formatted!;
  });
}

function passesCallerFilter(throwable: NativePointer, callerFilter: CallerFilter): boolean {
  const matcher = compileCallerFilter(callerFilter);
  const found = withJavaVm(() => hasMatchingCaller(throwable, matcher, (unread) => readJavaStack(unread).frames));
  // Undefined if the stack could not be read.
  return found !== undefined && found !== matcher.negated;
}

export const AndroidStackTrace: PlatformStackTrace = {
  // Pre-resolve the classes and methods of a walk so later walks don't need the linker lock.
  prepare() {
    if (!Java.available || javaWalkReady) return;
    const throwable = captureJavaStack();
    if (!throwable) return;
    withJavaVm(() => {
      stackMethods(throwable);
      readJavaStack(throwable);
    });
    try {
      Java.vm.perform(() => {
        Java.cast(throwable, Java.use("java.lang.Throwable")).getStackTrace();
        const stackTraceElement = Java.use("java.lang.StackTraceElement");
        void stackTraceElement.getClassName;
        void stackTraceElement.getMethodName;
        void stackTraceElement.getFileName;
        void stackTraceElement.getLineNumber;
      });
    } catch (_) {}
    release(throwable);
  },

  build(settings: HookSettings, request: StackTraceRequest): HookStackTrace {
    const { maxStackFrames: limit, nativeStackTrace, javaStackTrace, callerFilter } = settings;
    const { ctx, unsafeContext } = request;
    const filterCallers = request.filterCallers && callerFilter !== null;
    const wantsNativeFrames = nativeStackTrace && ctx !== undefined && limit > 0;
    const wantsJavaFrames = javaStackTrace && limit > 0;

    if (!wantsNativeFrames && !wantsJavaFrames && !filterCallers) {
      return { javaStackTrace: [], nativeStackTrace: [] };
    }

    if (unsafeContext === "signal-stack" || unsafeContext === "low-stack") {
      if (filterCallers) throw FilterMismatchError.INSTANCE;
      return { javaStackTrace: [], nativeStackTrace: [], skipped: unsafeContext };
    }

    const linkerBusy = unsafeContext === "linker-busy";
    // Before targetReady, a native hook can fire on a thread still attaching to the VM: tryGetEnv() returns a JNIEnv,
    // but walking its Java stack crashes the app. At `linker-busy`, only a pre-resolved walk avoids the linker lock.
    const javaBlocked = (unsafeContext === "before-ready" && ctx !== undefined) || (linkerBusy && !javaWalkReady);
    const canWalkJava = !javaBlocked && Java.available && Java.vm.tryGetEnv() !== null;
    if (filterCallers && !canWalkJava) throw FilterMismatchError.INSTANCE;

    const throwable = canWalkJava && (wantsJavaFrames || filterCallers) ? captureJavaStack() : undefined;
    const skipped = wantsJavaFrames && javaBlocked ? { skipped: unsafeContext } : undefined;
    const nativeFrames = () => (wantsNativeFrames && ctx ? nativeStackFrames(ctx, limit, linkerBusy) : []);
    let isReadLater = false;
    try {
      if (filterCallers && !(throwable && passesCallerFilter(throwable, callerFilter))) throw FilterMismatchError.INSTANCE;
      const rest = { nativeStackTrace: nativeFrames(), ...skipped };
      if (!throwable || !wantsJavaFrames) return { javaStackTrace: [], ...rest };
      isReadLater = unreadStacks.size < MAX_UNREAD_STACKS;
      if (isReadLater) return readLater(throwable, limit, rest);
      return { javaStackTrace: withJavaVm(() => formatJavaFrames(readJavaStack(throwable), limit)) ?? [], ...rest };
    } finally {
      if (throwable && !isReadLater) release(throwable);
    }
  },
};
