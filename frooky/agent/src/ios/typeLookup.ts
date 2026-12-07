import { LaterHooks, Resolution, Waiting } from "../shared/hook/hookManager";
import { moduleLoads } from "./moduleLoads";

// The hook declarations on one class or type name, e.g. `NSURL` or the pattern `MyApp.*ViewModel`, see lookUpTypes()
export type TypeLookup<TType, THook> = {
  // the indices of the declarations in HookManager.resolveHooks()
  indices: number[];
  // a `*` pattern: matching types that load later are hooked too
  isPattern: boolean;
  // the loaded types the name matches, by a unique key, e.g. the class name; `addedModules` is set on incremental loads
  find: (addedModules?: readonly Module[]) => Map<string, TType>;
  // the hooks of declaration `index` on `types`, or null if none of them has its method
  hooksFor: (index: number, types: TType[]) => THook[] | null;
  // installs hooks found after resolveHooks() resolved
  install: (hooks: THook[]) => void;
  laterHooks?: LaterHooks<THook[]>;
  // runs after the lookups of each module load that found types, e.g. to release what hooksFor() cached
  afterModuleLoad?: () => void;
};

// One Resolution per declaration of `lookup`, index-aligned with `lookup.indices`. A type that is loaded resolves right
// away. One that isn't is Waiting until a module load brings it, as iOS has no targetReady to look up again at. A
// pattern keeps matching the types of modules that load later; their hooks go to `laterHooks`.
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
