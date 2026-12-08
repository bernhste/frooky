import { LoadedHookEntry } from "./configDiff";
import { filteredCallCount, Hook, hooksMethods } from "./hook";
import { AlsoHookedBy, configLabel, HookProgress, HookStatistic } from "./hookDescriptions";

export class HookRegistry {
  private readonly configs = new Map<string, Map<string, LoadedHookEntry>>();
  private anonymousConfigCount = 0;
  private readonly eventCounts = new WeakMap<Hook, number>();
  // Summed whole-ms Date.now() deltas: avoids the 10x overhead of NativeFunction clock_gettime().
  private readonly decodeTimes = new WeakMap<Hook, number>();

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

  countEvent(hook: Hook, decodeMs: number): void {
    this.eventCounts.set(hook, (this.eventCounts.get(hook) ?? 0) + 1);
    this.decodeTimes.set(hook, (this.decodeTimes.get(hook) ?? 0) + decodeMs);
  }

  progress(): HookProgress {
    let hooked = 0;
    let notFound = 0;
    const resolvingLookups = new Set<unknown>();
    const waitingLookups = new Set<unknown>();
    for (const entries of this.configs.values()) {
      for (const entry of entries.values()) {
        if (entry.state === "installed") hooked += entry.hookedCount ?? 0;
        else if (entry.state === "resolving") resolvingLookups.add(entry.lookup ?? entry);
        else if (entry.state === "waiting") waitingLookups.add(entry.lookup ?? entry);
        else if (entry.state === "notFound") notFound++;
      }
    }
    return { hooked, resolving: resolvingLookups.size, waiting: waitingLookups.size, notFound };
  }

  statistics(lookup?: (fingerprint: string) => HookLookup): HookStatistic[] {
    const owners = new Map<Hook, { config: string; declaration: string; fingerprint: string; entry: LoadedHookEntry }>();
    for (const [configId, entries] of this.configs) {
      for (const [fingerprint, entry] of entries) {
        if (entry.state !== "installed") continue;
        for (const hook of entry.hooks ?? [])
          owners.set(hook, { config: configLabel(configId), declaration: declarationOf(fingerprint, entry), fingerprint, entry });
      }
    }

    const statistics: HookStatistic[] = [];
    for (const [configId, entries] of this.configs) {
      for (const [fingerprint, entry] of entries) {
        const state = entry.state;
        if (state === "removed") continue;
        const declaration = declarationOf(fingerprint, entry);
        const kindOf = entry.target ?? fingerprint;
        const isMethod = hooksMethods(kindOf.slice(0, kindOf.indexOf(":")));
        const alsoHookedBy = (hooks: Hook[]): AlsoHookedBy[] => {
          if (!lookup) return [];
          const others = new Map<string, AlsoHookedBy>();
          for (const hook of hooks) {
            // Count once per hook in this row even if the other declaration has multiple hooks on the same function.
            const counted = new Set<string>();
            for (const other of lookup(fingerprint).otherHooksOnSameFunction(hook)) {
              const owner = owners.get(other);
              if (!owner || owner.entry === entry) continue;
              const target = lookup(owner.fingerprint).describeInstalledHook(other) ?? owner.declaration;
              const key = JSON.stringify([owner.config, owner.declaration, target]);
              if (counted.has(key)) continue;
              counted.add(key);
              const known = others.get(key) ?? { config: owner.config, declaration: owner.declaration, target, overloads: isMethod ? 0 : null };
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
          events: hooks.reduce((count, hook) => count + (this.eventCounts.get(hook) ?? 0), 0),
          filtered: hooks.reduce((count, hook) => count + filteredCallCount(hook), 0),
          decodeMs: hooks.reduce((ms, hook) => ms + (this.decodeTimes.get(hook) ?? 0), 0),
          alsoHookedBy: state === "installed" ? alsoHookedBy(hooks) : [],
        });
        const hooksByTarget = new Map<string, Hook[]>();
        if (state === "installed" && lookup) {
          for (const hook of entry.hooks ?? []) {
            const target = lookup(fingerprint).describeInstalledHook(hook);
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

function declarationOf(fingerprint: string, entry: LoadedHookEntry): string {
  return entry.target ? entry.target.slice(entry.target.indexOf(":") + 1) : fingerprint;
}
