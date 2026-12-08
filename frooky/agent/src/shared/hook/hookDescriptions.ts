import { InputFrookyConfig } from "../frookyConfig";
import { describeNativeTarget } from "../inputParsing/inputNativeHookCollection";
import { describeObjcTarget } from "../inputParsing/inputObjcHookCollection";
import { describeSwiftTarget } from "../inputParsing/inputSwiftHookCollection";
import { plural } from "../utils";

export type HookProgress = { hooked: number; resolving: number; waiting: number; notFound: number };

export type HookStatistic = {
  config: string;
  target: string;
  declaration: string;
  state: "resolving" | "waiting" | "installed" | "notFound";
  waitsFor: string;
  overloads: number | null;
  events: number;
  filtered: number;
  decodeMs: number;
  alsoHookedBy: AlsoHookedBy[];
};

export type AlsoHookedBy = { config: string; declaration: string; target: string; overloads: number | null };

export type HookedSummary = {
  hookedMethods: number;
  hookedFunctions: number;
  waiting: number;
  notFound: number;
};

export type LoadSummary = HookedSummary & {
  added: number;
  updated: number;
  removed: number;
  retried: number;
  unchanged: number;
};

export function configLabel(configId: string): string {
  return configId.split(/[\\/]/).pop() || configId;
}

export function describeConfig(inputFrookyConfig: InputFrookyConfig, configId?: string): string {
  return configId !== undefined ? configLabel(configId) : (inputFrookyConfig.metadata?.name ?? "frooky config");
}

type DeclarationFields = {
  javaClass?: string;
  classLoader?: string;
  objcClass?: string;
  swiftType?: string;
  swiftKind?: string;
  method?: string;
  module?: string;
  symbol?: string;
  offset?: string;
};

function declarationFields(inputHook: unknown): DeclarationFields {
  return (typeof inputHook === "object" && inputHook !== null ? inputHook : {}) as DeclarationFields;
}

export function lookupOf(kind: string, inputHook: unknown): string | undefined {
  const hook = declarationFields(inputHook);
  const lookup = hook.javaClass ?? hook.objcClass ?? hook.swiftType ?? hook.module;
  if (!lookup) return undefined;
  return hook.classLoader ? `${kind}:${lookup}@${hook.classLoader}` : `${kind}:${lookup}`;
}

export function describeLookup(inputHook: unknown): string {
  const hook = declarationFields(inputHook);
  const matching = (name: string) => (name.includes("*") ? `matching '${name}'` : `'${name}'`);
  if (hook.javaClass) return `Java class '${hook.javaClass}'${hook.classLoader ? ` from class loader '${hook.classLoader}'` : ""}`;
  if (hook.objcClass) return `Objective-C class ${matching(hook.objcClass)}`;
  if (hook.swiftType) return `Swift ${hook.swiftKind ?? "type"} ${matching(hook.swiftType)}`;
  return `Module ${matching(hook.module ?? "")}`;
}

export function describeInputHook(inputHook: unknown): string {
  const target = targetOf("", inputHook);
  return target ? target.slice(1) : JSON.stringify(inputHook);
}

export function targetOf(kind: string, inputHook: unknown): string | undefined {
  const hook = declarationFields(inputHook);
  if (hook.javaClass && hook.method) return `${kind}:${hook.javaClass}.${hook.method}`;
  if (hook.objcClass && hook.method) return `${kind}:${describeObjcTarget(hook.objcClass, hook.method)}`;
  if (hook.swiftType && hook.method) return `${kind}:${describeSwiftTarget(hook.swiftType, hook.method)}`;
  if (hook.module && (hook.symbol || hook.offset)) return `${kind}:${describeNativeTarget(hook.module, hook)}`;
  return undefined;
}

export function describeHooked({ hookedMethods, hookedFunctions, waiting, notFound }: HookedSummary): string {
  const hooked: string[] = [];
  if (hookedMethods > 0) hooked.push(plural(hookedMethods, "method"));
  if (hookedFunctions > 0) hooked.push(plural(hookedFunctions, "function"));
  const parts = [hooked.length > 0 ? `hooked ${hooked.join(" and ")}` : "hooked nothing"];
  if (waiting > 0) parts.push(`${waiting} waiting`);
  if (notFound > 0) parts.push(`${notFound} not found`);
  return parts.join(", ");
}

export function describeLoad(summary: LoadSummary): string {
  const { added, updated, removed, retried, unchanged } = summary;
  const changes: string[] = [];
  if (added > 0) changes.push(`${added} new`);
  if (updated > 0) changes.push(`${updated} updated`);
  if (removed > 0) changes.push(`${removed} removed`);
  if (retried > 0) changes.push(`${retried} retried`);
  if (changes.length === 0) return "no changes";
  if (unchanged > 0) changes.push(`${unchanged} unchanged`);
  const text = changes.join(", ");
  return added + updated + retried > 0 ? `${text}; ${describeHooked(summary)}` : text;
}
