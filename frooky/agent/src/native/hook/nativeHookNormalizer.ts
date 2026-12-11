import { InputFrookyConfig } from "../../shared/frookyConfig";
import { FrookySettings } from "../../shared/frookySettings";
import { NativeHookDeclaration } from "../../shared/hook/hookDeclaration";
import { HookNormalizer } from "../../shared/hook/hookNormalizer";
import {
  describeNativeTarget,
  InputNativeHookCollection,
  isNativeHookCollection,
  normalizeNativeHook,
} from "../../shared/inputParsing/inputNativeHookCollection";
import { mergeCollectionSettings } from "../../shared/inputParsing/inputSettings";
import { logger } from "../../shared/logger";
import { CURRENT_PLATFORM, TargetPlatform } from "../../shared/platform";

export class NativeHookNormalizer implements HookNormalizer<NativeHookDeclaration, InputNativeHookCollection> {
  constructor(private readonly platform: TargetPlatform = CURRENT_PLATFORM) {}

  normalizeHooks(
    inputFrookyConfig: InputFrookyConfig,
    settings: FrookySettings,
    sanitizeSettings?: (declarations: NativeHookDeclaration[]) => NativeHookDeclaration[],
  ): NativeHookDeclaration[] {
    const nativeHookCollections = this.getHookCollections(inputFrookyConfig);
    const unblockedHooks: NativeHookDeclaration[] = [];

    for (const nativeHookCollection of nativeHookCollections) {
      const { hookSettings, decoderSettings } = mergeCollectionSettings(nativeHookCollection, settings);
      for (const inputNativeHook of nativeHookCollection.hooks) {
        const normalizedHook = normalizeNativeHook(inputNativeHook, nativeHookCollection.module, hookSettings, decoderSettings);
        const blocked = findBlockedFunction(normalizedHook, this.platform);
        if (blocked && !blocked.stackTraceOnly) {
          applyBlockedFunctions(normalizedHook, this.platform);
          continue;
        }
        unblockedHooks.push(normalizedHook);
      }
    }
    const sanitizedHooks = sanitizeSettings ? sanitizeSettings(unblockedHooks) : unblockedHooks;
    const normalizedNativeHooks = sanitizedHooks.map((hook) => {
      const allowedHook = applyBlockedFunctions(hook, this.platform)!;
      warnOnHighFrequencyLibcHook(allowedHook, this.platform);
      noteEarlyPlatformStackTrace(allowedHook, this.platform);
      return allowedHook;
    });
    if (logger.isEnabled("debug")) logger.debug(`Normalized Native hook: ${JSON.stringify(normalizedNativeHooks, null, 2)}`);
    return normalizedNativeHooks;
  }

  getHookCollections(inputFrookyConfig: InputFrookyConfig): InputNativeHookCollection[] {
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

// On iOS, libSystem.B.dylib re-exports C library symbols from libsystem_*.dylib.
export function isLibcModule(moduleName: string, platform: TargetPlatform = CURRENT_PLATFORM): boolean {
  const name = moduleName.toLowerCase().replace(/\.(so|dylib)$/, "");
  return platform === "ios" ? name === "libsystem.b" || name.startsWith("libsystem_") : name === "libc";
}

function isModule(moduleName: string, library: string): boolean {
  const normalized = moduleName.toLowerCase();
  return normalized === library || normalized === library.replace(/\.so$/, "");
}

type BlockedFunction = {
  // "libc.so" matches the platform's C library via isLibcModule().
  module: string;
  symbol: string;
  platforms: readonly TargetPlatform[];
  reason: string;
  runtime?: ScriptRuntime;
  stackTraceOnly?: boolean;
  earlyOnly?: boolean;
};

const ANDROID: readonly TargetPlatform[] = ["android"];
// iOS entries are blocked as a precaution without direct measurement.
const ANDROID_AND_IOS: readonly TargetPlatform[] = ["android", "ios"];

// Functions where hooking crashes or hangs the app (measured on Android 15 x86_64 under QuickJS and V8).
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
  // Android linker namespaces; iOS dlopen in libdyld.dylib has no namespace check.
  {
    module: "libdl.so",
    symbol: "dlopen",
    platforms: ANDROID,
    reason:
      "the linker picks the namespace by the caller's address, which the hook changes, so loading system libraries (e.g. graphics drivers) fails",
  },
  // V8 itself calls these during hook execution.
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
  // Called from ART's libsigchain.so.
  { module: "libc.so", symbol: "sigprocmask", platforms: ANDROID, stackTraceOnly: true, reason: "the native stack walk crashes the app in it" },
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

export function findBlockedFunction(hook: NativeHookDeclaration, platform: TargetPlatform = CURRENT_PLATFORM): BlockedFunction | undefined {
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

export function applyBlockedFunctions(hook: NativeHookDeclaration, platform: TargetPlatform = CURRENT_PLATFORM): NativeHookDeclaration | null {
  const blocked = findBlockedFunction(hook, platform);
  if (!blocked) return hook;
  const { hookSettings: settings } = hook;
  if (!blocked.stackTraceOnly) {
    const hint = blocked.runtime ? " Use the default QuickJS runtime to hook it." : "";
    const unmeasured = platform === "ios" ? " This was measured on Android; on iOS the hook is skipped as a precaution." : "";
    logger.warn(`Skipping hook for native function '${hook.symbol}' from module '${hook.module}': ${blocked.reason}.${hint}${unmeasured}`);
    return null;
  }
  if (settings.nativeStackTrace || settings.javaStackTrace) {
    logger.warn(`No stack traces for native function '${hook.symbol}' from module '${hook.module}': ${blocked.reason}.`);
    return { ...hook, hookSettings: { ...settings, nativeStackTrace: false, javaStackTrace: false } };
  }
  return hook;
}

export function warnOnHighFrequencyLibcHook(hook: NativeHookDeclaration, platform: TargetPlatform = CURRENT_PLATFORM): void {
  if (!hook.symbol || !HIGH_FREQUENCY_LIBC_SYMBOLS.has(hook.symbol) || !isLibcModule(hook.module, platform)) {
    return;
  }

  if (hook.hookSettings.nativeStackTrace || hook.hookSettings.javaStackTrace) {
    logger.warn(
      `Capturing stack traces on high-frequency libc function '${hook.symbol}' in '${hook.module}' can cause recursive stack unwinding or crashes. Keep stack traces disabled for low-level functions.`,
    );
  }

  if (hook.hookSettings.early && platform === "android" && hook.hookSettings.callerFilter.length === 0) {
    logger.warn(
      `Early hooking enabled for high-frequency libc function '${hook.symbol}' in '${hook.module}' without a callerFilter. This can cause deadlocks or ANRs (Application Not Responding) during app bootstrap. Specify a callerFilter to restrict callers.`,
    );
  }
}

export function noteEarlyPlatformStackTrace(hook: NativeHookDeclaration, platform: TargetPlatform = CURRENT_PLATFORM): void {
  if (platform !== "android" || !hook.hookSettings.early || !hook.hookSettings.javaStackTrace) return;
  logger.info(
    `${describeNativeTarget(hook.module, hook)} has early: true and javaStackTrace: its calls before targetReady get native frames, but no Java frames (skipped: before-ready), as walking the Java stack of a thread that is still attaching to the Java VM crashes the app.`,
  );
}
