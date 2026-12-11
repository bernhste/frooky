import { INTERCEPTOR_PATCH_BYTES } from "../gum/hookedCodeIndex";
import { moduleRegistry } from "../gum/moduleRegistry";
import { logger } from "../shared/logger";

const COMMIT_TIMEOUT_MS = 1000;

type PendingCommit = { address: NativePointer; code: ArrayBuffer };

function sameBytes(a: ArrayBuffer | null, b: ArrayBuffer): boolean {
  if (a === null || a.byteLength !== b.byteLength) return false;
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  return x.every((byte, i) => byte === y[i]);
}

// Runs callbacks inside the linker before module constructors and waits for Interceptor patches to commit.
export class NativeModuleWatcher {
  private readonly moduleWaiters = new Map<string, ((module: Module) => void)[]>();
  private readonly matchWatchers = new Set<{ matches: (module: Module) => boolean; onLoaded: (module: Module) => void }>();
  private stopObserving?: () => void;
  private pendingCommits: PendingCommit[] | null = null;

  whenLoaded<T>(moduleName: string, onLoaded: (module: Module) => T): { loaded: Promise<T>; cancel: () => void } {
    logger.debug(`Waiting for native module ${moduleName} to load.`);
    let waiter: (module: Module) => void = () => {};
    const loaded = new Promise<T>((resolve, reject) => {
      waiter = (module: Module) => {
        logger.debug(`Module '${moduleName}' loaded.`);
        try {
          resolve(onLoaded(module));
        } catch (e) {
          reject(e);
        }
      };
    });
    this.moduleWaiters.set(moduleName, [...(this.moduleWaiters.get(moduleName) ?? []), waiter]);
    this.observeModules();
    const cancel = () => {
      const waiters = this.moduleWaiters.get(moduleName)?.filter((other) => other !== waiter);
      if (!waiters) return;
      logger.debug(`Stopped waiting for native module ${moduleName}.`);
      if (waiters.length > 0) this.moduleWaiters.set(moduleName, waiters);
      else this.moduleWaiters.delete(moduleName);
      this.stopIfIdle();
    };
    return { loaded, cancel };
  }

  whenEachLoaded(matches: (module: Module) => boolean, onLoaded: (module: Module) => void): () => void {
    const watcher = { matches, onLoaded };
    this.matchWatchers.add(watcher);
    this.observeModules();
    return () => {
      this.matchWatchers.delete(watcher);
      this.stopIfIdle();
    };
  }

  beforePatch(address: NativePointer): void {
    if (!this.pendingCommits) return;
    try {
      this.pendingCommits.push({ address, code: address.readByteArray(INTERCEPTOR_PATCH_BYTES)! });
    } catch (_) {}
  }

  private observeModules(): void {
    this.stopObserving ??= moduleRegistry.onLoadSync((module) => this.handleLoaded(module), "hooks");
  }

  private stopIfIdle(): void {
    if (this.moduleWaiters.size > 0 || this.matchWatchers.size > 0) return;
    this.stopObserving?.();
    this.stopObserving = undefined;
  }

  private handleLoaded(module: Module): void {
    const byName = this.moduleWaiters.get(module.name);
    const byPath = module.path !== module.name ? this.moduleWaiters.get(module.path) : undefined;
    if (byName) this.moduleWaiters.delete(module.name);
    if (byPath) this.moduleWaiters.delete(module.path);
    let waiters = byName && byPath ? [...byName, ...byPath] : (byName ?? byPath);
    for (const watcher of this.matchWatchers) {
      if (watcher.matches(module)) waiters = waiters ? [...waiters, watcher.onLoaded] : [watcher.onLoaded];
    }
    if (!waiters || waiters.length === 0) return;
    this.pendingCommits = [];
    try {
      for (const waiter of waiters) waiter(module);
    } finally {
      const pending = this.pendingCommits;
      this.pendingCommits = null;
      this.stopIfIdle();
      this.waitUntilCommitted(pending, module.name);
    }
  }

  // Frida commits Interceptor patches only when no thread is in a hook callback.
  // Yield the JS lock until the entry bytes change so constructors do not run unhooked.
  private waitUntilCommitted(pending: PendingCommit[], moduleName: string): void {
    const start = Date.now();
    while (pending.some(({ address, code }) => sameBytes(address.readByteArray(code.byteLength), code))) {
      if (Date.now() - start >= COMMIT_TIMEOUT_MS) {
        logger.warn(`Hooks on ${moduleName} may miss calls while it loads: another thread delayed them by over ${COMMIT_TIMEOUT_MS}ms`);
        return;
      }
      // Yields the JS lock.
      Thread.sleep(0.001);
    }
  }
}
