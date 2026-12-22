import type { AgentContext } from "./agentContext";
import type { Param } from "../decoders/decodable";
import { DEFAULT_HOOK_SETTINGS } from "../defaultValues";
import type { InputFrookyConfig } from "../frookyConfig";
import type { FrookySettings, HookSettings } from "../frookySettings";
import { isJavaHookCollection } from "../inputParsing/inputJavaHookCollection";
import { isNativeHookCollection } from "../inputParsing/inputNativeHookCollection";
import { isObjcHookCollection } from "../inputParsing/inputObjcHookCollection";
import type { InputSettings } from "../inputParsing/inputSettings";
import { mergeSettings } from "../inputParsing/inputSettings";
import { isSwiftHookCollection } from "../inputParsing/inputSwiftHookCollection";
import { logger } from "../logger";
import { stringifyForLog } from "../logTypeName";
import { errorMessage } from "../utils";
import { compileArgFilter } from "./argFilter";
import { compileCallerFilter } from "./callerFilter";
import type { Hook, HookKind } from "./hook";
import type { HookManager } from "./hookManager";
import { declaredTargetFields, reportSkippedHook } from "./skippedHooks";

export type SupportedHookSettings = Readonly<Record<keyof HookSettings, boolean>>;

export type HookCollectionBase = {
  hooks: unknown[];
  settings?: InputSettings;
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
  normalizeCollection: (collection: TCollection, settings: FrookySettings, types: Readonly<Record<string, string>>) => TDeclaration[];
  finalizeHook?: (declaration: TDeclaration) => TDeclaration;
  createManager: (agent: AgentContext) => TManager;
};

export function defineHookKind<
  TDeclaration,
  TCollection extends HookCollectionBase,
  THook extends Hook = Hook,
  TManager extends HookManager<TDeclaration, THook, any> = HookManager<TDeclaration, THook, any>,
>(definition: HookKindDefinition<TDeclaration, TCollection, THook, TManager>): HookKindDefinition {
  return definition;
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

// Settings of a file apply to every kind of hook in it, so a kind that can't use one keeps its default.
export function resetUnsupportedSettings<T>(hooks: T[], supportedSettings: SupportedHookSettings): T[] {
  const unsupported = (Object.keys(supportedSettings) as (keyof HookSettings)[]).filter((key) => !supportedSettings[key]);
  const defaults = Object.fromEntries(unsupported.map((key) => [key, DEFAULT_HOOK_SETTINGS[key]]));
  return hooks.map((hook) => {
    const { hookSettings } = hook as { hookSettings?: HookSettings };
    return hookSettings ? { ...hook, hookSettings: { ...hookSettings, ...defaults } } : hook;
  });
}

function compileError(compile: () => unknown): string | undefined {
  try {
    compile();
    return undefined;
  } catch (e) {
    return errorMessage(e);
  }
}

export function dropInvalidCallerFilters<T>(hooks: T[], kindName: string, configLabel: string, kind?: HookKind): T[] {
  const warned = new Set<string>();
  return hooks.filter((hook) => {
    const callerFilter = (hook as { hookSettings?: HookSettings }).hookSettings?.callerFilter;
    const reason = callerFilter && compileError(() => compileCallerFilter(callerFilter));
    if (!reason) return true;
    const filter = JSON.stringify(callerFilter);
    if (!warned.has(filter)) logger.warn(`Skipping the ${kindName} hooks of ${configLabel} with the invalid callerFilter ${filter}: ${reason}`);
    warned.add(filter);
    if (kind) reportSkippedHook({ kind, target: declaredTargetFields(kind, hook), reason: `invalid callerFilter ${filter}: ${reason}` });
    return false;
  });
}

export function dropInvalidArgFilters<T>(hooks: T[], kindName: string, configLabel: string, kind?: HookKind): T[] {
  return hooks.filter((hook) => {
    for (const { settings } of (hook as { params?: Param[] }).params ?? []) {
      const { argFilter } = settings;
      const reason = argFilter && compileError(() => compileArgFilter(argFilter));
      if (reason === undefined) continue;
      const filter = JSON.stringify(argFilter);
      logger.warn(`Skipping a ${kindName} hook of ${configLabel} with the invalid argFilter ${filter}: ${reason}`);
      if (kind) reportSkippedHook({ kind, target: declaredTargetFields(kind, hook), reason: `invalid argFilter ${filter}: ${reason}` });
      return false;
    }
    return true;
  });
}

export function normalizeKindHooks<TDeclaration, TCollection extends HookCollectionBase>(
  hookKind: Pick<
    HookKindDefinition<TDeclaration, TCollection>,
    "name" | "isCollection" | "supportedSettings" | "normalizeCollection" | "finalizeHook"
  > & { kind?: HookKind },
  config: InputFrookyConfig,
  settings: FrookySettings,
  configLabel: string = "config",
): TDeclaration[] {
  const rawHooks: TDeclaration[] = [];
  for (const collection of config.hookCollections) {
    if (!hookKind.isCollection(collection)) continue;
    rawHooks.push(...hookKind.normalizeCollection(collection, mergeSettings(settings, collection.settings), config.types ?? {}));
  }
  const hooks = resetUnsupportedSettings(rawHooks, hookKind.supportedSettings);
  const { name, kind } = hookKind;
  const valid = dropInvalidArgFilters(dropInvalidCallerFilters(hooks, name, configLabel, kind), name, configLabel, kind);
  const normalized = hookKind.finalizeHook ? valid.map(hookKind.finalizeHook) : valid;
  if (logger.isEnabled("debug")) logger.debug(`Normalized ${hookKind.name} hooks: ${stringifyForLog(normalized)}`);
  return normalized;
}
