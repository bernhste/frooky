import { InputFrookyConfig } from "../../shared/frookyConfig";
import { FrookySettings } from "../../shared/frookySettings";
import { JavaHookDeclaration } from "../../shared/hook/hookDeclaration";
import { HookNormalizer } from "../../shared/hook/hookNormalizer";
import {
  InputJavaHookCollection,
  isJavaHookScope,
  mergeJavaHookCollectionSettings,
  normalizeJavaHook,
} from "../../shared/inputParsing/inputJavaHookCollection";
import { logger } from "../../shared/logger";

export class AndroidHookNormalizer implements HookNormalizer<JavaHookDeclaration, InputJavaHookCollection> {
  normalizeHooks(inputFrookyConfig: InputFrookyConfig, settings: FrookySettings): JavaHookDeclaration[] {
    const javaHookCollections = this.getPlatformHookCollections(inputFrookyConfig);
    const normalizedJavaHooks: JavaHookDeclaration[] = [];

    for (const javaHookCollection of javaHookCollections) {
      const { hookSettings, decoderSettings } = mergeJavaHookCollectionSettings(javaHookCollection, settings);
      for (const inputJavaHook of javaHookCollection.hooks) {
        const normalizedJavaHook = normalizeJavaHook(
          javaHookCollection.javaClass,
          inputJavaHook,
          hookSettings,
          decoderSettings,
          javaHookCollection.classLoader,
        );
        if (!removeBlockedMethods(normalizedJavaHook)) continue;
        if (normalizedJavaHook.hookSettings.early) {
          logger.warn(
            `Early hooking ('early: true') is not supported for Java method '${normalizedJavaHook.method}' from class '${javaHookCollection.javaClass}' because Java hooks require the Android runtime (ART) to be initialized.`,
          );
          normalizedJavaHook.hookSettings = { ...normalizedJavaHook.hookSettings, early: false };
        }
        normalizedJavaHooks.push(normalizedJavaHook);
      }
    }
    if (logger.isEnabled("debug")) logger.debug(`Normalized Java hook: ${JSON.stringify(normalizedJavaHooks, null, 2)}`);
    return normalizedJavaHooks;
  }

  getPlatformHookCollections(inputFrookyConfig: InputFrookyConfig): InputJavaHookCollection[] {
    return inputFrookyConfig.hookCollections.filter(isJavaHookScope);
  }
}

type BlockedMethod = {
  javaClass: string;
  method: string;
  params?: string[];
  reason: string;
};

const CALLER_LOADER_REASON = "it uses its caller's class loader, which the hook turns into the boot class loader, so it doesn't find the app's";

// Methods whose hooks crash or break ART/app execution regardless of hook-file settings.
export const BLOCKED_METHODS: BlockedMethod[] = [
  {
    javaClass: "java.lang.String",
    method: "$init",
    reason:
      "ART runs a String constructor as a java.lang.StringFactory method, so the hook never runs, and on Android 12 the app aborts as ART finds no StringFactory method for the hooked constructor. Hook the newStringFrom* methods of java.lang.StringFactory instead",
  },
  {
    javaClass: "java.lang.Object",
    method: "$init",
    reason: "every object allocation in the runtime calls Object.<init>, hooking it floods the event log and destabilizes ART",
  },
  {
    javaClass: "java.lang.Object",
    method: "getClass",
    reason:
      "frida-java-bridge checks the type of an object with Class.isInstance(), which calls getClass() itself on Android 12 and 14, so the hook calls itself until the thread's stack overflows",
  },
  { javaClass: "java.lang.Class", method: "forName", params: ["java.lang.String"], reason: `${CALLER_LOADER_REASON} classes` },
  { javaClass: "java.lang.System", method: "loadLibrary", reason: `${CALLER_LOADER_REASON} native libraries` },
  ...["AtomicIntegerFieldUpdater", "AtomicLongFieldUpdater", "AtomicReferenceFieldUpdater"].map((updater) => ({
    javaClass: `java.util.concurrent.atomic.${updater}`,
    method: "newUpdater",
    reason: "it checks its caller's access to the field, which the hook turns into the updater class, so it throws IllegalAccessException",
  })),
  ...[
    { javaClass: "dalvik.system.VMStack", method: "getStackClass2" },
    { javaClass: "sun.reflect.Reflection", method: "getCallerClass" },
  ].map((target) => ({
    ...target,
    reason: "the hook adds a frame, so it returns the wrong caller and e.g. Class.forName() doesn't find the app's classes",
  })),
];

export function findBlockedMethod(javaClass: string, method: string, paramTypes?: string[]): BlockedMethod | undefined {
  return BLOCKED_METHODS.find(
    (blocked) =>
      blocked.javaClass === javaClass &&
      blocked.method === method &&
      (!blocked.params || (paramTypes !== undefined && blocked.params.join(",") === paramTypes.join(","))),
  );
}

export function warnBlockedMethod(javaClass: string, method: string, blocked: BlockedMethod, paramTypes?: string[]): void {
  const target = blocked.params && paramTypes ? `${method}(${paramTypes.join(", ")})` : method;
  logger.warn(`Skipping hook for java method '${target}' from class '${javaClass}': ${blocked.reason}.`);
}

function removeBlockedMethods(hook: JavaHookDeclaration): boolean {
  const blocked = findBlockedMethod(hook.javaClass, hook.method);
  if (blocked) {
    warnBlockedMethod(hook.javaClass, hook.method, blocked);
    return false;
  }
  if (!hook.overloads?.length) return true;
  hook.overloads = hook.overloads.filter((overload) => {
    const paramTypes = overload.params.map((param) => param.type);
    const blockedOverload = findBlockedMethod(hook.javaClass, hook.method, paramTypes);
    if (blockedOverload) warnBlockedMethod(hook.javaClass, hook.method, blockedOverload, paramTypes);
    return !blockedOverload;
  });
  return hook.overloads.length > 0;
}
