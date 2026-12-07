// Cached ModuleMap for O(log M) address-to-module lookups, updated lazily when modules load or unload.
let moduleMap: ModuleMap | undefined;
let dirty = false;
let observer: ModuleObserver | undefined;

export function cachedModuleMap(): ModuleMap {
  if (!moduleMap) {
    moduleMap = new ModuleMap();
    observer = Process.attachModuleObserver({
      onAdded: () => {
        dirty = true;
      },
      onRemoved: () => {
        dirty = true;
      },
    });
    // attaching reports already-loaded modules, which the freshly created ModuleMap already has
    dirty = false;
    void observer;
  } else if (dirty) {
    moduleMap.update();
    dirty = false;
  }
  return moduleMap;
}

export function findCachedModuleByAddress(address: NativePointer): Module | null {
  return cachedModuleMap().find(address);
}
