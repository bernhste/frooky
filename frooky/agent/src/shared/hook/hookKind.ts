import type { FrookyAgent } from "../../FrookyAgent";
import { Param } from "../decoders/decodable";
import { DEFAULT_HOOK_SETTINGS } from "../defaultValues";
import { InputFrookyConfig } from "../frookyConfig";
import { FrookySettings, HookSettings } from "../frookySettings";
import { isJavaHookCollection } from "../inputParsing/inputJavaHookCollection";
import { isNativeHookCollection } from "../inputParsing/inputNativeHookCollection";
import { isObjcHookCollection } from "../inputParsing/inputObjcHookCollection";
import { InputDefaultDecoderSettings, InputHookSettings, mergeCollectionSettings } from "../inputParsing/inputSettings";
import { isSwiftHookCollection } from "../inputParsing/inputSwiftHookCollection";
import { logger } from "../logger";
import { compileArgFilter } from "./argFilter";
import { Hook, HookKind } from "./hook";
import type { HookManager } from "./hookManager";

export type SupportedHookSettings = Readonly<Record<keyof HookSettings, boolean>>;

export type HookCollectionBase = {
  hooks: unknown[];
  hookSettings?: InputHookSettings;
  decoderSettings?: InputDefaultDecoderSettings;
};

export type HookKindMeta<TDeclaration = any> = {
  kind: HookKind;
  name: string;
  hooksMethods: boolean;
  describeTarget: (declaration: TDeclaration) => string;
  lookupKey: (declaration: TDeclaration) => string;
  describeLookup: (declaration: TDeclaration) => string;
};

export type HookKindDefinition<
  TDeclaration = any,
  TCollection extends HookCollectionBase = any,
  THook extends Hook = Hook,
  TManager extends HookManager<TDeclaration, THook, any> = HookManager<TDeclaration, THook, any>,
> = HookKindMeta<TDeclaration> & {
  isCollection: (collection: object) => collection is TCollection;
  supportedSettings: SupportedHookSettings;
  normalizeCollection: (collection: TCollection, settings: FrookySettings) => TDeclaration[];
  finalizeHook?: (declaration: TDeclaration) => TDeclaration;
  createManager: (agent: FrookyAgent) => TManager;
};

export function defineHookKind<
  TDeclaration,
  TCollection extends HookCollectionBase,
  THook extends Hook = Hook,
  TManager extends HookManager<TDeclaration, THook, any> = HookManager<TDeclaration, THook, any>,
>(definition: HookKindDefinition<TDeclaration, TCollection, THook, TManager>): HookKindDefinition {
  return definition as unknown as HookKindDefinition;
}

export type CollectionKindInfo = {
  kind: HookKind;
  name: string;
  isCollection: (collection: object) => boolean;
};

// Bridge-free registry so platforms can name skipped collections of kinds they do not bundle.
export const COLLECTION_KINDS: readonly CollectionKindInfo[] = [
  { kind: "java", name: "Java", isCollection: isJavaHookCollection },
  { kind: "objc", name: "Objective-C", isCollection: isObjcHookCollection },
  { kind: "swift", name: "Swift", isCollection: isSwiftHookCollection },
  { kind: "native", name: "native", isCollection: isNativeHookCollection },
];

export function describeLookupName(name: string): string {
  return name.includes("*") ? `matching '${name}'` : `'${name}'`;
}

const HOOK_SETTING_KEYS: readonly (keyof HookSettings)[] = ["maxStackFrames", "nativeStackTrace", "javaStackTrace", "callerFilter", "early"];

const UNSUPPORTED_SETTING_REASONS: Partial<Record<keyof HookSettings, string>> = {
  nativeStackTrace: "Java hooks have no native call context",
  javaStackTrace: "iOS has no Java runtime",
  early: "only native hooks on Android wait for targetReady",
};

function isNonDefaultSetting<K extends keyof HookSettings>(key: K, value: HookSettings[K]): boolean {
  const defaultValue = DEFAULT_HOOK_SETTINGS[key];
  if (Array.isArray(value) && Array.isArray(defaultValue)) return value.length !== defaultValue.length;
  return value !== defaultValue;
}

export function sanitizeHookSettings<T>(hooks: T[], kindName: string, supportedSettings: SupportedHookSettings, configLabel: string): T[] {
  const warned = new Set<keyof HookSettings>();
  return hooks.map((hook) => {
    if (typeof hook !== "object" || hook === null || !("hookSettings" in hook)) return hook;
    const current = (hook as { hookSettings?: HookSettings }).hookSettings;
    if (!current) return hook;
    let updated: HookSettings | undefined;
    for (const key of HOOK_SETTING_KEYS) {
      if (supportedSettings[key] || !isNonDefaultSetting(key, current[key])) continue;
      if (!warned.has(key)) {
        warned.add(key);
        const label = typeof current[key] === "boolean" ? `${key}: ${current[key]}` : key;
        const reason = UNSUPPORTED_SETTING_REASONS[key];
        logger.warn(`Ignoring '${label}' on ${kindName} hooks of ${configLabel}${reason ? `: ${reason}` : ""}`);
      }
      updated ??= { ...current };
      (updated as Record<keyof HookSettings, unknown>)[key] = DEFAULT_HOOK_SETTINGS[key];
    }
    return updated ? { ...hook, hookSettings: updated } : hook;
  });
}

function errorMessage(compile: () => unknown): string | undefined {
  try {
    compile();
    return undefined;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

export function dropInvalidCallerFilters<T>(hooks: T[], kindName: string, configLabel: string): T[] {
  const warned = new Set<string>();
  return hooks.filter((hook) => {
    const { hookSettings } = hook as { hookSettings?: HookSettings };
    let valid = true;
    for (const pattern of hookSettings?.callerFilter ?? []) {
      const reason = errorMessage(() => new RegExp(pattern));
      if (reason === undefined) continue;
      valid = false;
      if (warned.has(pattern)) continue;
      warned.add(pattern);
      logger.warn(
        `Skipping the ${kindName} hooks of ${configLabel} with the callerFilter '${pattern}'. It is no valid regular expression (wildcards such as '**' are not supported): ${reason}`,
      );
    }
    return valid;
  });
}

export function dropInvalidArgFilters<T>(hooks: T[], kindName: string, configLabel: string): T[] {
  return hooks.filter((hook) => {
    const { params = [], overloads = [] } = hook as { params?: Param[]; overloads?: { params?: Param[] }[] };
    for (const { settings } of [...params, ...overloads.flatMap((overload) => overload.params ?? [])]) {
      const { argFilter } = settings;
      const reason = argFilter && errorMessage(() => compileArgFilter(argFilter));
      if (reason === undefined) continue;
      logger.warn(`Skipping a ${kindName} hook of ${configLabel} with the invalid argFilter ${JSON.stringify(argFilter)}: ${reason}`);
      return false;
    }
    return true;
  });
}

export function normalizeKindHooks<TDeclaration, TCollection extends HookCollectionBase>(
  hookKind: Pick<
    HookKindDefinition<TDeclaration, TCollection>,
    "name" | "isCollection" | "supportedSettings" | "normalizeCollection" | "finalizeHook"
  >,
  config: InputFrookyConfig,
  settings: FrookySettings,
  configLabel: string = "config",
): TDeclaration[] {
  const rawHooks: TDeclaration[] = [];
  for (const collection of config.hookCollections) {
    if (!hookKind.isCollection(collection)) continue;
    rawHooks.push(...hookKind.normalizeCollection(collection, mergeCollectionSettings(collection, settings)));
  }
  const sanitized = sanitizeHookSettings(rawHooks, hookKind.name, hookKind.supportedSettings, configLabel);
  const valid = dropInvalidArgFilters(dropInvalidCallerFilters(sanitized, hookKind.name, configLabel), hookKind.name, configLabel);
  const normalized = hookKind.finalizeHook ? valid.map(hookKind.finalizeHook) : valid;
  if (logger.isEnabled("debug")) logger.debug(`Normalized ${hookKind.name} hooks: ${JSON.stringify(normalized, null, 2)}`);
  return normalized;
}
