import { InputFrookyConfig } from "../../shared/frookyConfig";
import { FrookySettings } from "../../shared/frookySettings";
import { NativeHookDeclaration } from "../../shared/hook/hookDeclaration";
import { HookNormalizer } from "../../shared/hook/hookNormalizer";
import {
  describeNativeTarget,
  InputNativeHookCollection,
  isNativeHookCollection,
  mergeNativeHookCollectionSettings,
  normalizeNativeHook,
} from "../../shared/inputParsing/inputNativeHookCollection";
import { logger } from "../../shared/logger";

// The normalizer of the native hooks of a process on `platform`: `linux` (Android) or `darwin` (iOS)
export class NativeHookNormalizer implements HookNormalizer<NativeHookDeclaration, InputNativeHookCollection> {
  constructor(private readonly platform: string = Process.platform) {}

  normalizeHooks(inputFrookyConfig: InputFrookyConfig, settings: FrookySettings): NativeHookDeclaration[] {
    const nativeHookCollections = this.getPlatformHookCollections(inputFrookyConfig);
    const normalizedNativeHooks: NativeHookDeclaration[] = [];

    for (const nativeHookCollection of nativeHookCollections) {
      const { hookSettings, decoderSettings } = mergeNativeHookCollectionSettings(nativeHookCollection, settings);
      for (const inputNativeHook of nativeHookCollection.hooks) {
        const normalizedHook = normalizeNativeHook(inputNativeHook, nativeHookCollection.module, hookSettings, decoderSettings);
        const allowedHook = applyBlockedFunctions(normalizedHook, this.platform);
        if (!allowedHook) continue;
        warnOnHighFrequencyLibcHook(allowedHook, this.platform);
        noteEarlyPlatformStackTrace(allowedHook);
        normalizedNativeHooks.push(allowedHook);
      }
    }
    if (logger.isEnabled("debug")) logger.debug(`Normalized Native hook: ${JSON.stringify(normalizedNativeHooks, null, 2)}`);
    return normalizedNativeHooks;
  }

  getPlatformHookCollections(inputFrookyConfig: InputFrookyConfig): InputNativeHookCollection[] {
    return inputFrookyConfig.hookCollections.filter(isNativeHookCollection);
  }
}

export const HIGH_FREQUENCY_LIBC_SYMBOLS = new Set([
  "open",
  "openat",
  "close",
  "read",
  "write",
  "mmap",
  "mprotect",
  "malloc",
  "free",
  "memcpy",
  "memset",
]);

// Whether `moduleName` is the C library on `platform`: `libc.so` on Android; on iOS `libSystem.B.dylib` and the
// libsystem_*.dylib it re-exports, e.g. libsystem_pthread.dylib (pthread_getspecific), libsystem_malloc.dylib
// (malloc) or libsystem_kernel.dylib (read). The name is enough: a hook on a function in a module that doesn't
// define it is skipped by resolveSymbol(), so of these modules only the one that defines it gets the hook.
export function isLibcModule(moduleName: string, platform: string = Process.platform): boolean {
  const name = moduleName.toLowerCase().replace(/\.(so|dylib)$/, "");
  return platform === "darwin" ? name === "libsystem.b" || name.startsWith("libsystem_") : name === "libc";
}

// e.g. `libdl.so` or `libdl` for `libdl.so`
function isModule(moduleName: string, library: string): boolean {
  const normalized = moduleName.toLowerCase();
  return normalized === library || normalized === library.replace(/\.so$/, "");
}

type BlockedFunction = {
  // `libc.so` stands for the C library of each platform, see isLibcModule(); another name is matched as it is
  module: string;
  symbol: string;
  // `linux` (Android), `darwin` (iOS)
  platforms: readonly string[];
  // completes "Skipping hook for native function 'x' from module 'y': "
  reason: string;
  // only blocked under this runtime
  runtime?: ScriptRuntime;
  // the hook is kept without stack traces
  stackTraceOnly?: boolean;
  // only for hooks with `early: true`, which run before targetReady
  earlyOnly?: boolean;
};

const ANDROID = ["linux"];
// iOS entries are not measured: they are blocked there because the same cause is likely
const ANDROID_AND_IOS = ["linux", "darwin"];

// Functions a hook breaks the app on, whatever the hook file says. Measured on Android 15 (x86_64) with a hook on
// each low-level function, with and without stack traces, under QuickJS and V8. Not measured on iOS.
export const BLOCKED_FUNCTIONS: BlockedFunction[] = [
  {
    module: "libc.so",
    symbol: "pthread_getspecific",
    platforms: ANDROID_AND_IOS,
    reason: "Frida's Interceptor uses it itself, so installing the hook hangs the app",
  },
  {
    module: "libc.so",
    symbol: "pthread_setspecific",
    platforms: ANDROID_AND_IOS,
    reason: "Frida's Interceptor uses it itself, so installing the hook hangs the app",
  },
  // Android's linker namespaces; iOS's dlopen is in libdyld.dylib and has none
  {
    module: "libdl.so",
    symbol: "dlopen",
    platforms: ANDROID,
    reason:
      "the linker picks the namespace by the caller's address, which the hook changes, so loading system libraries (e.g. graphics drivers) fails",
  },
  // V8 itself, not bionic, calls these; whether its Darwin build calls clock_gettime while it runs a hook is unknown
  {
    module: "libc.so",
    symbol: "memset",
    runtime: "V8",
    platforms: ANDROID_AND_IOS,
    reason: "V8 calls it itself while it runs a hook, which re-enters V8 and crashes the app",
  },
  {
    module: "libc.so",
    symbol: "clock_gettime",
    runtime: "V8",
    platforms: ANDROID_AND_IOS,
    reason: "V8 calls it itself while it runs a hook, which re-enters V8 and crashes the app",
  },
  // its calls come from ART's libsigchain.so
  { module: "libc.so", symbol: "sigprocmask", platforms: ANDROID, stackTraceOnly: true, reason: "the native stack walk crashes the app in it" },
  // the app's start-up before targetReady, which on iOS resolves right away
  {
    module: "libc.so",
    symbol: "mmap",
    runtime: "V8",
    platforms: ANDROID,
    stackTraceOnly: true,
    earlyOnly: true,
    reason: "with early: true, a stack trace in it under V8 stops the app's start-up",
  },
];

export function findBlockedFunction(hook: NativeHookDeclaration, platform: string = Process.platform): BlockedFunction | undefined {
  if (!hook.symbol) return undefined;
  return BLOCKED_FUNCTIONS.find(
    (blocked) =>
      blocked.symbol === hook.symbol &&
      blocked.platforms.includes(platform) &&
      (blocked.module === "libc.so" ? isLibcModule(hook.module, platform) : isModule(hook.module, blocked.module)) &&
      (!blocked.runtime || blocked.runtime === Script.runtime) &&
      (!blocked.earlyOnly || hook.hookSettings.early),
  );
}

// Null if BLOCKED_FUNCTIONS blocks the hook's function, else the hook, without stack traces if it blocks those
export function applyBlockedFunctions(hook: NativeHookDeclaration, platform: string = Process.platform): NativeHookDeclaration | null {
  const blocked = findBlockedFunction(hook, platform);
  if (!blocked) return hook;
  const { hookSettings: settings } = hook;
  if (!blocked.stackTraceOnly) {
    const hint = blocked.runtime ? " Use the default QuickJS runtime to hook it." : "";
    const unmeasured = platform === "darwin" ? " This was measured on Android; on iOS the hook is skipped as a precaution." : "";
    logger.warn(`Skipping hook for native function '${hook.symbol}' from module '${hook.module}': ${blocked.reason}.${hint}${unmeasured}`);
    return null;
  }
  if (settings.nativeStackTrace || settings.javaStackTrace) {
    logger.warn(`No stack traces for native function '${hook.symbol}' from module '${hook.module}': ${blocked.reason}.`);
    return { ...hook, hookSettings: { ...settings, nativeStackTrace: false, javaStackTrace: false } };
  }
  return hook;
}

export function warnOnHighFrequencyLibcHook(hook: NativeHookDeclaration, platform: string = Process.platform): void {
  if (!hook.symbol || !HIGH_FREQUENCY_LIBC_SYMBOLS.has(hook.symbol) || !isLibcModule(hook.module, platform)) {
    return;
  }

  if (hook.hookSettings.nativeStackTrace || hook.hookSettings.javaStackTrace) {
    logger.warn(
      `Capturing stack traces on high-frequency libc function '${hook.symbol}' in '${hook.module}' can cause recursive stack unwinding or crashes. Keep stack traces disabled for low-level functions.`,
    );
  }

  if (hook.hookSettings.early && hook.hookSettings.callerFilter.length === 0) {
    logger.warn(
      `Early hooking enabled for high-frequency libc function '${hook.symbol}' in '${hook.module}' without a callerFilter. This can cause deadlocks or ANRs (Application Not Responding) during app bootstrap. Specify a callerFilter to restrict callers.`,
    );
  }
}

// A native hook's calls before targetReady get no Java frames, see AndroidStackTrace.build()
export function noteEarlyPlatformStackTrace(hook: NativeHookDeclaration): void {
  if (!hook.hookSettings.early || !hook.hookSettings.javaStackTrace) return;
  logger.info(
    `${describeNativeTarget(hook.module, hook)} has early: true and javaStackTrace: its calls before targetReady get native frames, but no Java frames (skipped: before-ready), as walking the Java stack of a thread that is still attaching to the Java VM crashes the app.`,
  );
}
