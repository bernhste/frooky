import { logger } from "./logger";

// A native exception that is about to kill the process, sent to the host.
export interface CrashReport {
  // Frida's exception type, e.g. `abort` or `access-violation`
  type: string;
  // e.g. `libc.so!abort+0xc0`
  address: string;
  // frames of the crashing thread that lie in a module or in a hook's code, innermost first, starting with `address`
  backtrace: CrashFrame[];
  // installed native, Objective-C and Swift hooks (e.g. `libfoo.so+0x1a2b4`, `-[NSUserDefaults setObject:forKey:]`)
  // in modules that appear in `backtrace`, or whose code outside a module does
  hooks: string[];
}

export interface CrashFrame {
  // e.g. `0x7ea6c5247803 libfoo.so!Java_Foo_bar+0x43`
  frame: string;
  // the installed hook whose function contains the frame, e.g. `libfoo.so+0x7b0`
  hook?: string;
}

// The installed hooks of a hook manager whose hooks have native code (HookedCodeIndex), see
// HookManager.crashHookLookup(). Java hooks have none: frida-java-bridge runs them from ART and the Frida agent.
export interface CrashHookLookup {
  // Runs in the signal handler for every native exception: address comparisons only, no allocation
  isInHookedCode(address: NativePointer): boolean;
  describeHooksInModulesOf(addresses: NativePointer[]): string[];
  describeHookedFunctionAt(address: NativePointer): string | undefined;
}

// Several hook managers' lookups as one, see FrookyAgent.reportCrashes()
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

// Whether a native exception is likely fatal. ART raises and handles access violations itself (implicit null
// and suspend checks, stack walks), so those are only reported if the faulting instruction is in a module with a hook
// or in a hook's code outside a module, see CrashHookLookup.isInHookedCode().
export function isReportableException(type: string, inHookedCode: boolean): boolean {
  if (type === "access-violation") return inHookedCode;
  return type === "abort" || type === "illegal-instruction" || type === "arithmetic";
}

// Reports the first likely fatal native exception, before the process dies. Frida's own `crash` (with the
// `detached` signal) is empty for some crashes, e.g. ART aborting after a JNI error, and doesn't name hooks.
export function installCrashReporter(hooks: CrashHookLookup, report: (crash: CrashReport) => void): void {
  // Under V8, an installed exception handler makes a hook on e.g. libc's strlen crash the app with a SIGTRAP inside
  // Frida's agent, even if it is never called. Frida still reports the crash, without the hooks.
  if (Script.runtime === "V8") {
    logger.info("Native crash reporter disabled under V8: crashes are reported without the hooked functions involved.");
    return;
  }
  let reported = false;
  Process.setExceptionHandler((details) => {
    // Runs in the signal handler, usually on the thread's 32 KB signal stack, for every access violation ART
    // handles itself. Decided before the backtrace and symbolizing, which overflow that stack under QuickJS.
    if (reported) return false;
    try {
      if (!isReportableException(details.type, hooks.isInHookedCode(details.address))) return false;
      let frames: NativePointer[] = [];
      try {
        frames = Thread.backtrace(details.context, Backtracer.FUZZY);
      } catch (_) {
        // report without a backtrace
      }
      // The backtrace doesn't include the crashing instruction itself. A hook's code outside a module, e.g. the
      // callback of a swizzled ObjC method, stays in it.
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
      // the reporter must never fail itself
    }
    // let ART's fault handler or the default handler deal with it
    return false;
  });
}
