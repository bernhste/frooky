import type { InputFrookyConfig } from "../frookyConfig";
import type { HookKind } from "../hook/hook";
import { plural } from "../utils";

export type HookProgress = { hooked: number; resolving: number; waiting: number; notFound: number };

export type CheckedHook = {
  config: string;
  target: string;
  state: "resolved" | "waiting" | "notFound";
};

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

// One hook as the last record of the output lists it.
export type HookSummary = {
  hookFile?: string;
  kind: HookKind;
  target: Record<string, unknown>;
  state: "hooked" | "waiting" | "notFound" | "skipped";
  recorded: number;
  filtered: number;
  waitsFor?: string;
  reason?: string;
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
