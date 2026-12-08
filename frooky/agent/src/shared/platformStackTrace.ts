import { HookSettings } from "./frookySettings";

export type UnsafeContext =
  // Alternate signal stack (typically 32 KB); symbolizing or a Java walk can overflow it.
  | "signal-stack"
  // Another thread holds the linker lock (dlopen/dlclose); the accurate backtracer needs it via dl_iterate_phdr.
  | "linker-busy"
  | "low-stack"
  // In spawn mode before app code runs, a native hook can fire on a thread still attaching to the VM.
  | "before-ready";

export interface HookStackTrace {
  javaStackTrace: string[];
  nativeStackTrace: string[];
  skipped?: UnsafeContext;
}

export const EMPTY_STACK_TRACE: HookStackTrace = Object.freeze({
  javaStackTrace: [],
  nativeStackTrace: [],
});

export interface StackTraceRequest {
  ctx?: CpuContext;
  unsafeContext?: UnsafeContext;
  filterCallers: boolean;
}

export interface PlatformStackTrace {
  prepare?(): void;
  // Throws FilterMismatchError if filterCallers is set and callerFilter does not match.
  build(settings: HookSettings, request: StackTraceRequest): HookStackTrace;
}

const filterCache = new WeakMap<string[], RegExp[]>();

export function compileCallerFilter(patterns: string[]): RegExp[] {
  let regExps = filterCache.get(patterns);
  if (regExps === undefined) {
    regExps = patterns.map((pattern) => new RegExp(pattern));
    filterCache.set(patterns, regExps);
  }
  return regExps;
}

export function needsStackTrace(settings: HookSettings): boolean {
  return settings.javaStackTrace || settings.nativeStackTrace;
}
