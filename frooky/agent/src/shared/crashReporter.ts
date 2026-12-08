import { logger } from "./logger";

export interface CrashReport {
  type: string;
  address: string;
  backtrace: CrashFrame[];
  hooks: string[];
}

export interface CrashFrame {
  frame: string;
  hook?: string;
}

export interface CrashHookLookup {
  // Runs in the signal handler for every native exception: address comparisons only, no allocation.
  isInHookedCode(address: NativePointer): boolean;
  describeHooksInModulesOf(addresses: NativePointer[]): string[];
  describeHookedFunctionAt(address: NativePointer): string | undefined;
}

export function combineCrashHookLookups(lookups: CrashHookLookup[]): CrashHookLookup {
  return {
    isInHookedCode(address: NativePointer): boolean {
      for (let i = 0; i < lookups.length; i++) {
        if (lookups[i].isInHookedCode(address)) return true;
      }
      return false;
    },
    describeHooksInModulesOf: (addresses) => [...new Set(lookups.flatMap((lookup) => lookup.describeHooksInModulesOf(addresses)))],
    describeHookedFunctionAt(address: NativePointer): string | undefined {
      for (const lookup of lookups) {
        const description = lookup.describeHookedFunctionAt(address);
        if (description !== undefined) return description;
      }
      return undefined;
    },
  };
}

const MAX_BACKTRACE_FRAMES = 16;

// ART handles its own access violations (null/suspend checks, stack walks), so only report
// access violations that fault inside hooked code.
export function isReportableException(type: string, inHookedCode: boolean): boolean {
  if (type === "access-violation") return inHookedCode;
  return type === "abort" || type === "illegal-instruction" || type === "arithmetic";
}

// Frida's detached crash info is empty for some crashes (e.g. ART JNI aborts) and does not name hooks.
export function installCrashReporter(hooks: CrashHookLookup, report: (crash: CrashReport) => void): void {
  // Under V8, an exception handler causes hooks on functions like libc strlen to SIGTRAP inside Frida's agent.
  if (Script.runtime === "V8") {
    logger.info("Native crash reporter disabled under V8: crashes are reported without the hooked functions involved.");
    return;
  }
  let reported = false;
  Process.setExceptionHandler((details) => {
    // Runs on the thread's 32 KB signal stack for every ART fault; filter before backtracing
    // or symbolizing, which would overflow that stack under QuickJS.
    if (reported) return false;
    try {
      if (!isReportableException(details.type, hooks.isInHookedCode(details.address))) return false;
      let frames: NativePointer[] = [];
      try {
        frames = Thread.backtrace(details.context, Backtracer.FUZZY);
      } catch (_) {
        // Report without a backtrace.
      }
      // Backtrace omits the faulting instruction; keep frames in modules or out-of-module hook callbacks.
      const addresses = [details.address, ...frames].filter(
        (address) => DebugSymbol.fromAddress(address).moduleName !== null || hooks.isInHookedCode(address),
      );
      const hookedCode = hooks.describeHooksInModulesOf(addresses);
      reported = true;
      report({
        type: details.type,
        address: DebugSymbol.fromAddress(details.address).toString(),
        backtrace: addresses
          .slice(0, MAX_BACKTRACE_FRAMES)
          .map((address) => ({ frame: DebugSymbol.fromAddress(address).toString(), hook: hooks.describeHookedFunctionAt(address) })),
        hooks: hookedCode,
      });
    } catch (_) {
      // The crash reporter must never throw.
    }
    // Pass the fault on to ART or the default signal handler.
    return false;
  });
}
