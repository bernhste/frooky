import { moduleRegistry } from "../gum/moduleRegistry";
import type { LaterHooks, Resolution } from "../shared/hook/hookManager";
import { watchLookup } from "../shared/hook/watchLookup";

// The module observer fires while dyld maps a module, before the Objective-C and Swift runtimes register its classes.
const SETTLE_MS = 50;

export type TypeLookup<TType, THook> = {
  indices: number[];
  isPattern: boolean;
  find: (addedModules?: readonly Module[]) => Map<string, TType>;
  hooksFor: (index: number, types: TType[]) => THook[] | null;
  install: (hooks: THook[]) => number;
  laterHooks?: LaterHooks<THook[]>;
  afterModuleLoad?: () => void;
};

// Unloaded types stay Waiting until a module load brings them; patterns keep matching later loads via laterHooks.
export function lookUpTypes<TType, THook>(lookup: TypeLookup<TType, THook>): Resolution<THook[] | null>[] {
  const { indices, isPattern, find, hooksFor, install, laterHooks, afterModuleLoad } = lookup;
  const seen = new Set<string>();
  const takeNewTypes = (addedModules?: readonly Module[]): TType[] => {
    const types: TType[] = [];
    for (const [key, type] of find(addedModules)) {
      if (seen.has(key)) continue;
      seen.add(key);
      types.push(type);
    }
    return types;
  };

  return watchLookup<TType[], THook>({
    indices,
    keepMatching: isPattern,
    findNow: () => {
      moduleRegistry.ensureObserved();
      const first = takeNewTypes();
      return first.length > 0 ? first : null;
    },
    hooksFor,
    install,
    laterHooks,
    subscribe: ({ onFound, markWaiting }) => {
      markWaiting();
      return moduleRegistry.onLoadSettled((addedModules) => {
        const types = takeNewTypes(addedModules);
        if (types.length === 0) return;
        try {
          onFound(types);
        } finally {
          afterModuleLoad?.();
        }
      }, SETTLE_MS);
    },
  });
}
