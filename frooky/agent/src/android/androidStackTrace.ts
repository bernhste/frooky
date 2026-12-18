import Java from "frida-java-bridge";
import { nativeStackFrames } from "../gum/nativeStackTrace";
import { HookSettings } from "../shared/frookySettings";
import { HookStackTrace, PlatformStackTrace, StackTraceRequest } from "../shared/platformStackTrace";
import { CallerMatcher, compileCallerFilter } from "../shared/hook/callerFilter";
import { FilterMismatchError } from "../shared/utils";

let throwableClass: Java.Wrapper | undefined;
let javaWalkReady = false;

function getThrowableClass(): Java.Wrapper {
  return (throwableClass ??= Java.use("java.lang.Throwable"));
}

function formatStackTraceElement(element: Java.Wrapper): string {
  const className: string = element.getClassName();
  const methodName: string = element.getMethodName();
  const fileName: string = element.getFileName() ?? "";
  const lineNumber: number = element.getLineNumber();
  return `${className}.${methodName} (${fileName}:${lineNumber})`;
}

// Innermost first; caller must be attached to the VM.
function captureJavaStack(): Java.Wrapper[] {
  let elements: Java.Wrapper[] = [];
  try {
    // Use Java.vm.perform(), not Java.perform(), which queues until the app's class loader is set.
    Java.vm.perform(() => {
      const raw = getThrowableClass().$new().getStackTrace();
      if (raw) elements = raw;
    });
    javaWalkReady = true;
  } catch (_) {}
  return elements;
}

function passesCallerFilter(elements: Java.Wrapper[], { matchesName, negated }: CallerMatcher): boolean {
  // The stack could not be captured.
  if (elements.length === 0) return false;
  // Skip index 0 (the hooked method itself).
  for (let i = 1; i < elements.length; i++) {
    const element = elements[i];
    if (matchesName(`${element.getClassName()}.${element.getMethodName()}`)) return !negated;
  }
  return negated;
}

export const AndroidStackTrace: PlatformStackTrace = {
  // Pre-resolve Throwable and StackTraceElement wrappers so later walks don't need the linker lock.
  prepare() {
    if (!Java.available || javaWalkReady) return;
    try {
      Java.vm.perform(() => {
        getThrowableClass().$new().getStackTrace();
        const stackTraceElement = Java.use("java.lang.StackTraceElement");
        void stackTraceElement.getClassName;
        void stackTraceElement.getMethodName;
        void stackTraceElement.getFileName;
        void stackTraceElement.getLineNumber;
      });
      javaWalkReady = true;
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

    const elements = canWalkJava && (wantsJavaFrames || filterCallers) ? captureJavaStack() : [];
    if (filterCallers && !passesCallerFilter(elements, compileCallerFilter(callerFilter))) throw FilterMismatchError.INSTANCE;

    const nativeFrames = wantsNativeFrames && ctx ? nativeStackFrames(ctx, limit, linkerBusy) : [];
    const javaFrames: string[] = [];
    if (wantsJavaFrames) {
      const count = Math.min(elements.length, limit);
      for (let i = 0; i < count; i++) {
        javaFrames.push(formatStackTraceElement(elements[i]));
      }
    }
    const skipped = wantsJavaFrames && javaBlocked ? unsafeContext : undefined;
    return { javaStackTrace: javaFrames, nativeStackTrace: nativeFrames, ...(skipped && { skipped }) };
  },
};
