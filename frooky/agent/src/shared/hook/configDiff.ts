import { logger } from "../logger";
import { stableStringify } from "../utils";
import { Hook, HookKind } from "./hook";
import { HookKindMeta } from "./hookKind";

export type LoadedHookEntry = {
  kind: HookKind;
  hooksMethods: boolean;
  state: "resolving" | "waiting" | "installed" | "notFound" | "removed";
  target: string;
  lookup: string;
  waitsFor: string;
  hooks?: Hook[];
  hookedCount?: number;
};

export type HookToResolve = { inputHook: unknown; entry: LoadedHookEntry };

export type ConfigDiff = {
  entries: Map<string, LoadedHookEntry>;
  toResolve: Map<HookKind, HookToResolve[]>;
  removedEntries: LoadedHookEntry[];
  added: number;
  updated: number;
  removed: number;
  retried: number;
  unchanged: number;
};

// Retried declarations reuse their entry; a new declaration replacing a removed one with the same target counts as updated.
export function diffConfig(
  previousEntries: Map<string, LoadedHookEntry> | undefined,
  hooksByKind: ReadonlyMap<HookKindMeta, unknown[]>,
  retryNotFound: boolean,
): ConfigDiff {
  const entries = new Map<string, LoadedHookEntry>();
  const toResolve = new Map<HookKind, HookToResolve[]>();
  const addedEntries: LoadedHookEntry[] = [];
  let unchanged = 0;
  let retried = 0;

  const diff = (hookKind: HookKindMeta, inputHooks: unknown[], kindToResolve: HookToResolve[]) => {
    const { kind } = hookKind;
    for (const inputHook of inputHooks) {
      const fingerprint = `${kind}:${stableStringify(inputHook)}`;
      if (entries.has(fingerprint)) {
        logger.debug(`Skipping duplicate hook declaration: ${fingerprint}`);
        continue;
      }
      const previousEntry = previousEntries?.get(fingerprint);
      if (previousEntry && !(retryNotFound && previousEntry.state === "notFound")) {
        entries.set(fingerprint, previousEntry);
        unchanged++;
        continue;
      }
      const entry: LoadedHookEntry = previousEntry ?? {
        kind,
        hooksMethods: hookKind.hooksMethods,
        state: "resolving",
        target: hookKind.describeTarget(inputHook),
        lookup: `${kind}:${hookKind.lookupKey(inputHook)}`,
        waitsFor: hookKind.describeLookup(inputHook),
      };
      if (previousEntry) retried++;
      else addedEntries.push(entry);
      entries.set(fingerprint, entry);
      kindToResolve.push({ inputHook, entry });
    }
  };
  for (const [hookKind, inputHooks] of hooksByKind) {
    const kindToResolve: HookToResolve[] = [];
    diff(hookKind, inputHooks, kindToResolve);
    toResolve.set(hookKind.kind, kindToResolve);
  }

  const targetKey = (entry: LoadedHookEntry) => `${entry.kind}:${entry.target}`;
  const removedEntries: LoadedHookEntry[] = [];
  const removedTargets = new Map<string, number>();
  for (const [fingerprint, previousEntry] of previousEntries ?? []) {
    if (entries.get(fingerprint) === previousEntry) continue;
    removedEntries.push(previousEntry);
    const key = targetKey(previousEntry);
    removedTargets.set(key, (removedTargets.get(key) ?? 0) + 1);
  }

  let updated = 0;
  for (const entry of addedEntries) {
    const key = targetKey(entry);
    const removedCount = removedTargets.get(key) ?? 0;
    if (removedCount === 0) continue;
    removedTargets.set(key, removedCount - 1);
    updated++;
  }

  return {
    entries,
    toResolve,
    removedEntries,
    added: addedEntries.length - updated,
    updated,
    removed: removedEntries.length - updated,
    retried,
    unchanged,
  };
}
