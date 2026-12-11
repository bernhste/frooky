import type { FrookyAgent } from "../../FrookyAgent";
import { DEFAULT_HOOK_SETTINGS } from "../defaultValues";
import { InputFrookyConfig } from "../frookyConfig";
import { FrookySettings, HookSettings } from "../frookySettings";
import { isJavaHookCollection } from "../inputParsing/inputJavaHookCollection";
import { isNativeHookCollection } from "../inputParsing/inputNativeHookCollection";
import { isObjcHookCollection } from "../inputParsing/inputObjcHookCollection";
import { isSwiftHookCollection } from "../inputParsing/inputSwiftHookCollection";
import { logger } from "../logger";
import { Hook, HookKind } from "./hook";
import type { HookManager } from "./hookManager";
import type { HookNormalizer } from "./hookNormalizer";

export type SupportedHookSettings = Readonly<Record<keyof HookSettings, boolean>>;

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
  TCollection extends object = any,
  THook extends Hook = Hook,
  TManager extends HookManager<TDeclaration, THook, any> = HookManager<TDeclaration, THook, any>,
> = HookKindMeta<TDeclaration> & {
  isCollection: (collection: object) => collection is TCollection;
  supportedSettings: SupportedHookSettings;
  normalizer: HookNormalizer<TDeclaration, TCollection>;
  createManager: (agent: FrookyAgent) => TManager;
  onAgentCreated?: (agent: FrookyAgent, manager: TManager) => void;
};

export function defineHookKind<TDeclaration, TCollection extends object, THook extends Hook, TManager extends HookManager<TDeclaration, THook, any>>(
  definition: HookKindDefinition<TDeclaration, TCollection, THook, TManager>,
): HookKindDefinition {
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

export function normalizeKindHooks<TDeclaration, TCollection extends object>(
  hookKind: Pick<HookKindDefinition<TDeclaration, TCollection>, "name" | "supportedSettings" | "normalizer">,
  config: InputFrookyConfig,
  settings: FrookySettings,
  configLabel: string,
): TDeclaration[] {
  let sanitized = false;
  const sanitize = (hooks: TDeclaration[]): TDeclaration[] => {
    sanitized = true;
    return sanitizeHookSettings(hooks, hookKind.name, hookKind.supportedSettings, configLabel);
  };
  const normalized = hookKind.normalizer.normalizeHooks(config, settings, sanitize);
  return sanitized ? normalized : sanitize(normalized);
}
