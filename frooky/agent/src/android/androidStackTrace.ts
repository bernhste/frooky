import Java from "frida-java-bridge";
import { nativeStackFrames } from "../native/nativeStackTrace";
import { HookSettings } from "../shared/frookySettings";
import { compileCallerFilter, HookStackTrace, PlatformStackTrace, StackTraceRequest } from "../shared/platformStackTrace";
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

// The current thread's Java stack frames as StackTraceElement wrappers, innermost first.
// The thread must be attached to the VM (Java.vm.tryGetEnv()).
function captureJavaStack(): Java.Wrapper[] {
  let elements: Java.Wrapper[] = [];
  try {
    // not Java.perform(), which queues the callback until the app's class loader is set
    Java.vm.perform(() => {
      const raw = getThrowableClass().$new().getStackTrace();
      if (raw) elements = raw;
    });
    javaWalkReady = true;
  } catch (_) {
    // return empty stack on failure
  }
  return elements;
}

// Whether any caller frame (skipping index 0, the hooked method itself) matches one of `regExps`.
function matchesAnyCaller(elements: Java.Wrapper[], regExps: RegExp[]): boolean {
  for (let i = 1; i < elements.length; i++) {
    const element = elements[i];
    const name = `${element.getClassName()}.${element.getMethodName()}`;
    if (regExps.some((regExp) => regExp.test(name))) return true;
  }
  return false;
}

export const AndroidStackTrace: PlatformStackTrace = {
  // Resolves Throwable and StackTraceElement wrappers before hooks run, so later walks don't need the linker's lock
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
    } catch (_) {
      // lazily retried on first walk
    }
  },

  build(settings: HookSettings, request: StackTraceRequest): HookStackTrace {
    const { maxStackFrames: limit, nativeStackTrace, javaStackTrace, callerFilter } = settings;
    const { ctx, unsafeContext } = request;
    const filterCallers = request.filterCallers && callerFilter.length > 0;
    const wantsNativeFrames = nativeStackTrace && ctx !== undefined && limit > 0;
    const wantsJavaFrames = javaStackTrace && limit > 0;

    // nothing requested: skip the expensive native and Java backtraces
    if (!wantsNativeFrames && !wantsJavaFrames && !filterCallers) {
      return { javaStackTrace: [], nativeStackTrace: [] };
    }

    // too little stack for symbolizing or a Java walk
    if (unsafeContext === "signal-stack" || unsafeContext === "low-stack") {
      if (filterCallers) throw FilterMismatchError.INSTANCE;
      return { javaStackTrace: [], nativeStackTrace: [], skipped: unsafeContext };
    }

    const linkerBusy = unsafeContext === "linker-busy";
    // Before targetReady, a native hook can fire on a thread that is still attaching to the VM: tryGetEnv() already
    // returns its JNIEnv, but walking its Java stack crashes the app. A Java hook's thread runs Java code, so it's
    // attached. At `linker-busy`, only an initialized walk avoids resolving classes while the linker lock is held.
    const javaBlocked = (unsafeContext === "before-ready" && ctx !== undefined) || (linkerBusy && !javaWalkReady);
    // on a thread without Java, no app frame can be on the Java stack
    const canWalkJava = !javaBlocked && Java.available && Java.vm.tryGetEnv() !== null;
    if (filterCallers && !canWalkJava) throw FilterMismatchError.INSTANCE;

    const elements = canWalkJava && (wantsJavaFrames || filterCallers) ? captureJavaStack() : [];
    if (filterCallers) {
      const regExps = compileCallerFilter(callerFilter);
      // the whole stack, as an app often calls the hooked method through libraries (e.g. app -> OkHttp -> Cipher),
      // without the hooked method itself on top
      if (!matchesAnyCaller(elements, regExps)) throw FilterMismatchError.INSTANCE;
    }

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
