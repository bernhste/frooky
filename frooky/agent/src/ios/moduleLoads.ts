import { setTimeoutOnJsThread } from "../shared/jsThread";
import { logger } from "../shared/logger";

// How long after the last module load the listeners run. The module observer calls back while dyld maps a module,
// before the Objective-C and Swift runtimes have registered its classes, so the lookups run once loading settles.
const SETTLE_MS = 50;

// Calls listeners on the JS thread after modules have loaded, e.g. to look for classes that weren't loaded before
export class ModuleLoads {
  private readonly listeners = new Set<() => void>();
  private observer?: ModuleObserver;
  private scheduled = false;
  private lastLoad = 0;

  // Returns what removes `listener` again
  onLoad(listener: () => void): () => void {
    this.listeners.add(listener);
    this.observer ??= Process.attachModuleObserver({ onAdded: () => this.schedule() });
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0 && this.observer) {
        this.observer.detach();
        this.observer = undefined;
      }
    };
  }

  private schedule(): void {
    if (this.listeners.size === 0) return;
    this.lastLoad = Date.now();
    if (this.scheduled) return;
    this.scheduled = true;
    const run = () => {
      if (this.listeners.size === 0) {
        this.scheduled = false;
        return;
      }
      const wait = this.lastLoad + SETTLE_MS - Date.now();
      if (wait > 0) {
        setTimeoutOnJsThread(run, wait);
        return;
      }
      this.scheduled = false;
      for (const listener of [...this.listeners]) {
        try {
          listener();
        } catch (e) {
          logger.error(`Failed to look up classes after a module loaded: ${e}`);
        }
      }
    };
    setTimeoutOnJsThread(run, SETTLE_MS);
  }
}

export const moduleLoads = new ModuleLoads();
