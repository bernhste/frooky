import { setTimeoutOnJsThread } from "../shared/jsThread";
import { logger } from "../shared/logger";

// How long after the last module load the listeners run. The module observer calls back while dyld maps a module,
// before the Objective-C and Swift runtimes have registered its classes, so the lookups run once loading settles.
const SETTLE_MS = 50;

// Calls listeners on the JS thread after modules have loaded, passing the newly loaded modules
export class ModuleLoads {
  private readonly listeners = new Set<(addedModules: readonly Module[]) => void>();
  private observer?: ModuleObserver;
  private scheduled = false;
  private lastLoad = 0;
  private pendingModules = new Map<string, Module>();

  // Returns what removes `listener` again
  onLoad(listener: (addedModules: readonly Module[]) => void): () => void {
    this.listeners.add(listener);
    // Attached once and kept, like NativeModuleWatcher's: attaching calls onAdded() for every loaded module, which
    // would make each listener enumerate the classes of all of them again. Ignoring the calls during attach instead
    // would drop a module that dyld mapped between a listener's own full lookup and the attach.
    this.observer ??= Process.attachModuleObserver({ onAdded: (module) => this.schedule(module) });
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) this.pendingModules.clear();
    };
  }

  private schedule(module: Module): void {
    if (this.listeners.size === 0) return;
    this.pendingModules.set(module.path, module);
    this.lastLoad = Date.now();
    if (this.scheduled) return;
    this.scheduled = true;
    const run = () => {
      if (this.listeners.size === 0) {
        this.scheduled = false;
        this.pendingModules.clear();
        return;
      }
      const wait = this.lastLoad + SETTLE_MS - Date.now();
      if (wait > 0) {
        setTimeoutOnJsThread(run, wait);
        return;
      }
      this.scheduled = false;
      const added = [...this.pendingModules.values()];
      this.pendingModules.clear();
      for (const listener of [...this.listeners]) {
        try {
          listener(added);
        } catch (e) {
          logger.error(`Failed to look up classes after a module loaded: ${e}`);
        }
      }
    };
    setTimeoutOnJsThread(run, SETTLE_MS);
  }
}

export const moduleLoads = new ModuleLoads();
