import type { LoadedHookEntry } from "./configDiff";
import type { Hook, HookKind } from "./hook";
import { filteredCallCount } from "./hook";
import type { AlsoHookedBy, HookProgress, HookStatistic, HookSummary } from "./hookDescriptions";
import { configLabel } from "./hookDescriptions";

export class HookRegistry {
  private readonly configs = new Map<string, Map<string, LoadedHookEntry>>();
  private readonly hookFiles = new Map<string, string>();
  private anonymousConfigCount = 0;

  hookFileOf(configId: string): string | undefined {
    return this.hookFiles.get(configId);
  }

  setHookFile(configId: string, hookFile: string): void {
    this.hookFiles.set(configId, hookFile);
  }

  has(configId: string): boolean {
    return this.configs.has(configId);
  }

  get(configId: string): Map<string, LoadedHookEntry> | undefined {
    return this.configs.get(configId);
  }

  set(configId: string, entries: Map<string, LoadedHookEntry>): void {
    this.configs.set(configId, entries);
  }

  idOf(configId?: string): string {
    return configId ?? `#${++this.anonymousConfigCount}`;
  }

  progress(): HookProgress {
    let hooked = 0;
    let notFound = 0;
    const resolvingLookups = new Set<unknown>();
    const waitingLookups = new Set<unknown>();
    for (const entries of this.configs.values()) {
      for (const entry of entries.values()) {
        if (entry.state === "installed") hooked += entry.hookedCount ?? 0;
        else if (entry.state === "resolving") resolvingLookups.add(entry.lookup);
        else if (entry.state === "waiting") waitingLookups.add(entry.lookup);
        else if (entry.state === "notFound") notFound++;
      }
    }
    return { hooked, resolving: resolvingLookups.size, waiting: waitingLookups.size, notFound };
  }

  // One row per installed hook, i.e. per overload, and one per declaration without a hook.
  summary(targetOf: (kind: HookKind, hook: Hook) => Record<string, unknown> | undefined): HookSummary[] {
    const rows: HookSummary[] = [];
    for (const [configId, entries] of this.configs) {
      const hookFile = this.hookFiles.get(configId);
      for (const entry of entries.values()) {
        const { kind, state } = entry;
        if (state === "removed") continue;
        if (state !== "installed") {
          const waiting = state !== "notFound";
          rows.push({
            hookFile,
            kind,
            target: entry.declaredTarget,
            state: waiting ? "waiting" : "notFound",
            recorded: 0,
            filtered: 0,
            ...(waiting && { waitsFor: entry.waitsFor }),
          });
          continue;
        }
        for (const hook of entry.hooks ?? []) {
          const target = targetOf(kind, hook);
          if (!target) continue;
          rows.push({
            hookFile: hook.hookFile ?? hookFile,
            kind,
            target,
            state: "hooked",
            recorded: hook.recordedCalls ?? 0,
            filtered: filteredCallCount(hook),
          });
        }
      }
    }
    return rows;
  }

  statistics(lookup?: (kind: HookKind) => HookLookup): HookStatistic[] {
    const owners = new Map<Hook, { config: string; entry: LoadedHookEntry }>();
    for (const [configId, entries] of this.configs) {
      for (const entry of entries.values()) {
        if (entry.state !== "installed") continue;
        for (const hook of entry.hooks ?? []) owners.set(hook, { config: configLabel(configId), entry });
      }
    }

    const statistics: HookStatistic[] = [];
    for (const [configId, entries] of this.configs) {
      for (const entry of entries.values()) {
        const { state, target: declaration, hooksMethods: isMethod } = entry;
        if (state === "removed") continue;
        const alsoHookedBy = (hooks: Hook[]): AlsoHookedBy[] => {
          if (!lookup) return [];
          const others = new Map<string, AlsoHookedBy>();
          for (const hook of hooks) {
            // Count once per hook in this row even if the other declaration has multiple hooks on the same function.
            const counted = new Set<string>();
            for (const other of lookup(entry.kind).otherHooksOnSameFunction(hook)) {
              const owner = owners.get(other);
              if (!owner || owner.entry === entry) continue;
              const target = lookup(owner.entry.kind).describeInstalledHook(other) ?? owner.entry.target;
              const key = JSON.stringify([owner.config, owner.entry.target, target]);
              if (counted.has(key)) continue;
              counted.add(key);
              const known = others.get(key) ?? {
                config: owner.config,
                declaration: owner.entry.target,
                target,
                overloads: isMethod ? 0 : null,
              };
              if (known.overloads !== null) known.overloads++;
              others.set(key, known);
            }
          }
          return [...others.values()];
        };
        const row = (target: string, hooks: Hook[], overloads: number): HookStatistic => ({
          config: configLabel(configId),
          target,
          declaration,
          state,
          waitsFor: entry.waitsFor,
          overloads: isMethod ? overloads : null,
          events: hooks.reduce((count, hook) => count + (hook.recordedCalls ?? 0), 0),
          filtered: hooks.reduce((count, hook) => count + filteredCallCount(hook), 0),
          decodeMs: hooks.reduce((ms, hook) => ms + (hook.decodeMs ?? 0), 0),
          alsoHookedBy: state === "installed" ? alsoHookedBy(hooks) : [],
        });
        const hooksByTarget = new Map<string, Hook[]>();
        if (state === "installed" && lookup) {
          for (const hook of entry.hooks ?? []) {
            const target = lookup(entry.kind).describeInstalledHook(hook);
            if (target !== undefined) hooksByTarget.set(target, [...(hooksByTarget.get(target) ?? []), hook]);
          }
        }
        if (hooksByTarget.size === 0) statistics.push(row(declaration, entry.hooks ?? [], entry.hookedCount ?? 0));
        for (const [target, hooks] of hooksByTarget) statistics.push(row(target, hooks, hooks.length));
      }
    }
    return statistics;
  }
}

export type HookLookup = {
  describeInstalledHook: (hook: Hook) => string | undefined;
  otherHooksOnSameFunction: (hook: Hook) => Hook[];
};
