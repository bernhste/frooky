import { nativeStackFrames } from "../native/nativeStackTrace";
import { HookSettings } from "../shared/frookySettings";
import { HookStackTrace, PlatformStackTrace, StackTraceRequest } from "../shared/platformStackTrace";

// iOS stack traces have native frames only: Objective-C and Swift methods are native code and show up by their
// symbols, e.g. `-[NSURLSession dataTaskWithRequest:] (CFNetwork:0x1a2b3c)`. Every hook matches its callerFilter
// against the direct caller itself (see NativeCallerFilter), so `filterCallers` is never set.
export const IosStackTrace: PlatformStackTrace = {
  build(settings: HookSettings, request: StackTraceRequest): HookStackTrace {
    const { maxStackFrames: limit, nativeStackTrace } = settings;
    const { ctx, unsafeContext } = request;
    if (!nativeStackTrace || ctx === undefined || limit <= 0) return { javaStackTrace: [], nativeStackTrace: [] };
    // too little stack for symbolizing
    if (unsafeContext === "signal-stack" || unsafeContext === "low-stack") {
      return { javaStackTrace: [], nativeStackTrace: [], skipped: unsafeContext };
    }
    return { javaStackTrace: [], nativeStackTrace: nativeStackFrames(ctx, limit) };
  },
};
