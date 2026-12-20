import Java from "frida-java-bridge";
import { nativeStackFrames } from "../gum/nativeStackTrace";
import { HookSettings } from "../shared/frookySettings";
import { HookStackTrace, PlatformStackTrace, StackTraceRequest } from "../shared/platformStackTrace";
import { CallerMatcher, compileCallerFilter } from "../shared/hook/callerFilter";
import { FilterMismatchError } from "../shared/utils";

// The stack as `Throwable.printStackTrace()` writes it, one `<class>.<method>(<file>:<line>)` per frame, innermost first.
// Reading it as one text takes one call into Java, its elements take several calls for each frame.
type JavaStack = { throwable: Java.Wrapper; frames: string[] };

const FRAME_SEPARATOR = "\n\tat ";
const FRAME_WITH_LINE = /^([^(]+)\((?:Unknown Source|(.*)):(\d+)\)$/s;

// Frames whose text leaves out the file or the line, e.g. `(Native Method)`. Both are the same for every call.
const MAX_CACHED_FRAMES = 10_000;
const elementFrameCache = new Map<string, string>();

let throwableClass: Java.Wrapper | undefined;
let logClass: Java.Wrapper | undefined;
let javaWalkReady = false;

export function formatStackTraceElement(element: Java.Wrapper): string {
  const className: string = element.getClassName();
  const methodName: string = element.getMethodName();
  const fileName: string = element.getFileName() ?? "";
  const lineNumber: number = element.getLineNumber();
  return `${className}.${methodName} (${fileName}:${lineNumber})`;
}

export function readJavaStack(throwable: Java.Wrapper): JavaStack {
  logClass ??= Java.use("android.util.Log");
  const text: string = logClass.getStackTraceString(throwable);
  return { throwable, frames: text.trimEnd().split(FRAME_SEPARATOR).slice(1) };
}

// The caller must be attached to the VM.
function captureJavaStack(): JavaStack | undefined {
  let stack: JavaStack | undefined;
  try {
    // Use Java.vm.perform(), not Java.perform(), which queues until the app's class loader is set.
    Java.vm.perform(() => {
      throwableClass ??= Java.use("java.lang.Throwable");
      stack = readJavaStack(throwableClass.$new());
    });
    javaWalkReady = true;
  } catch (_) {}
  return stack;
}

export function formatJavaFrames({ throwable, frames }: JavaStack, limit: number): string[] {
  let elements: Java.Wrapper[] | undefined;
  return frames.slice(0, limit).map((frame, i) => {
    const [, method, fileName = "", line] = FRAME_WITH_LINE.exec(frame) ?? [];
    if (line !== undefined) return `${method} (${fileName}:${line})`;
    let formatted = elementFrameCache.get(frame);
    if (formatted === undefined) {
      Java.vm.perform(() => {
        elements ??= throwable.getStackTrace() as Java.Wrapper[];
        formatted = formatStackTraceElement(elements[i]);
      });
      if (elementFrameCache.size >= MAX_CACHED_FRAMES) elementFrameCache.clear();
      elementFrameCache.set(frame, formatted!);
    }
    return formatted!;
  });
}

function passesCallerFilter(frames: readonly string[], { matchesName, negated }: CallerMatcher): boolean {
  // The stack could not be captured.
  if (frames.length === 0) return false;
  // Skip index 0 (the hooked method itself).
  for (let i = 1; i < frames.length; i++) {
    if (matchesName(frames[i].slice(0, frames[i].indexOf("(")))) return !negated;
  }
  return negated;
}

export const AndroidStackTrace: PlatformStackTrace = {
  // Pre-resolve the classes and methods of a walk so later walks don't need the linker lock.
  prepare() {
    if (!Java.available || javaWalkReady) return;
    const stack = captureJavaStack();
    if (!stack) return;
    try {
      Java.vm.perform(() => {
        stack.throwable.getStackTrace();
        const stackTraceElement = Java.use("java.lang.StackTraceElement");
        void stackTraceElement.getClassName;
        void stackTraceElement.getMethodName;
        void stackTraceElement.getFileName;
        void stackTraceElement.getLineNumber;
      });
    } catch (_) {}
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

    const stack = canWalkJava && (wantsJavaFrames || filterCallers) ? captureJavaStack() : undefined;
    if (filterCallers && !passesCallerFilter(stack?.frames ?? [], compileCallerFilter(callerFilter))) throw FilterMismatchError.INSTANCE;

    const nativeFrames = wantsNativeFrames && ctx ? nativeStackFrames(ctx, limit, linkerBusy) : [];
    const javaFrames = wantsJavaFrames && stack ? formatJavaFrames(stack, limit) : [];
    const skipped = wantsJavaFrames && javaBlocked ? unsafeContext : undefined;
    return { javaStackTrace: javaFrames, nativeStackTrace: nativeFrames, ...(skipped && { skipped }) };
  },
};
