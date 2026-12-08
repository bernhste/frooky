import { LaterHooks, Resolution, Waiting } from "../shared/hook/hookManager";
import { moduleLoads } from "./moduleLoads";

export type TypeLookup<TType, THook> = {
  indices: number[];
  isPattern: boolean;
  find: (addedModules?: readonly Module[]) => Map<string, TType>;
  hooksFor: (index: number, types: TType[]) => THook[] | null;
  install: (hooks: THook[]) => void;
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
  const wanted = (index: number) => !laterHooks || laterHooks.wanted(index);
  const addLater = (types: TType[]) => {
    for (const index of indices.filter(wanted)) {
      const hooks = hooksFor(index, types);
      if (!hooks) continue;
      install(hooks);
      laterHooks!.add(index, hooks);
    }
  };

  const first = takeNewTypes();
  if (first.length > 0 && (!isPattern || !laterHooks)) return indices.map((index) => hooksFor(index, first));

  let stop: () => void = () => {};
  if (laterHooks) {
    const remaining = new Set(indices);
    for (const index of indices) {
      laterHooks.onRemoved(index, () => {
        remaining.delete(index);
        if (remaining.size === 0) stop();
      });
    }
  }

  if (first.length > 0) {
    stop = moduleLoads.onLoad((addedModules) => {
      const types = takeNewTypes(addedModules);
      if (types.length === 0) return;
      try {
        addLater(types);
      } finally {
        afterModuleLoad?.();
      }
    });
    return indices.map((index) => hooksFor(index, first));
  }

  const settles: ((hooks: THook[] | null) => void)[] = [];
  const waiting = indices.map(() => new Promise<THook[] | null>((resolve) => settles.push(resolve)));
  let settled = false;
  stop = moduleLoads.onLoad((addedModules) => {
    const types = takeNewTypes(addedModules);
    if (types.length === 0) return;
    try {
      if (settled) {
        addLater(types);
        return;
      }
      settled = true;
      if (!isPattern || !laterHooks) stop();
      indices.forEach((index, i) => settles[i](wanted(index) ? hooksFor(index, types) : null));
    } finally {
      afterModuleLoad?.();
    }
  });
  return waiting.map((promise) => Promise.resolve<Waiting<THook[] | null>>({ waiting: promise }));
}
