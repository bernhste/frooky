import type { LaterHooks, Resolution, Waiting } from "./hookManager";

export type LookupHandlers<TFound> = {
  onFound: (found: TFound) => void;
  markWaiting: () => void;
};

export type WatchLookup<TFound, THook> = {
  indices: readonly number[];
  keepMatching: boolean;
  findNow: () => TFound | null;
  hooksFor: (index: number, found: TFound) => THook[] | null;
  install: (hooks: THook[]) => number;
  installFirstLate?: boolean;
  laterHooks?: LaterHooks<THook[]>;
  subscribe: (handlers: LookupHandlers<TFound>) => () => void;
};

export function cancelWhenAllRemoved(indices: readonly number[], laterHooks: LaterHooks<any> | undefined, cancel: () => void): void {
  if (!laterHooks || indices.length === 0) return;
  const remaining = new Set(indices);
  for (const index of indices) {
    laterHooks.onRemoved(index, () => {
      if (remaining.delete(index) && remaining.size === 0) cancel();
    });
  }
}

export function watchLookup<TFound, THook>(lookup: WatchLookup<TFound, THook>): Resolution<THook[] | null>[] {
  const { indices, keepMatching, findNow, hooksFor, install, installFirstLate = false, laterHooks, subscribe } = lookup;
  const wanted = (index: number) => !laterHooks || laterHooks.wanted(index);
  const installLater = (found: TFound) => {
    for (const index of indices.filter(wanted)) {
      const hooks = hooksFor(index, found);
      if (!hooks) continue;
      const hookedCount = install(hooks);
      laterHooks!.installed(index, hooks, hookedCount);
    }
  };

  const first = findNow();
  if (first !== null) {
    const initial = indices.map((index) => (wanted(index) ? hooksFor(index, first) : null));
    if (keepMatching && laterHooks) {
      let stopped = false;
      let stop: () => void = () => {};
      const stopOnce = () => {
        if (stopped) return;
        stopped = true;
        stop();
      };
      stop = subscribe({
        onFound: (found) => {
          if (!indices.some(wanted)) {
            stopOnce();
            return;
          }
          installLater(found);
        },
        markWaiting: () => {},
      });
      if (stopped) stop();
      cancelWhenAllRemoved(indices, laterHooks, stopOnce);
    }
    return initial;
  }

  type PendingSlot = {
    resolveInitial?: (value: THook[] | null | Waiting<THook[] | null>) => void;
    resolveWaiting?: (value: THook[] | null) => void;
    reject?: (reason: unknown) => void;
  };
  const slots: PendingSlot[] = indices.map(() => ({}));
  const resolutions = slots.map(
    (slot) =>
      new Promise<THook[] | null | Waiting<THook[] | null>>((resolve, reject) => {
        slot.resolveInitial = resolve;
        slot.reject = reject;
      }),
  );
  let settled = false;
  let waitingMarked = false;
  let stopped = false;
  let stop: () => void = () => {};
  const stopOnce = () => {
    if (stopped) return;
    stopped = true;
    stop();
  };
  const markWaiting = () => {
    if (waitingMarked || settled) return;
    waitingMarked = true;
    for (const slot of slots) {
      const resolveOuter = slot.resolveInitial;
      if (!resolveOuter) continue;
      slot.resolveInitial = undefined;
      const waiting = new Promise<THook[] | null>((resolve, reject) => {
        slot.resolveWaiting = resolve;
        slot.reject = reject;
      });
      resolveOuter({ waiting });
    }
  };
  stop = subscribe({
    onFound: (found) => {
      if (settled) {
        if (laterHooks && indices.some(wanted)) installLater(found);
        else stopOnce();
        return;
      }
      settled = true;
      if (!keepMatching || !laterHooks) stopOnce();
      indices.forEach((index, i) => {
        const slot = slots[i];
        const resolve = slot.resolveInitial ?? slot.resolveWaiting;
        const { reject } = slot;
        slot.resolveInitial = slot.resolveWaiting = slot.reject = undefined;
        try {
          const hooks = wanted(index) ? hooksFor(index, found) : null;
          if (hooks && installFirstLate) install(hooks);
          resolve?.(hooks);
        } catch (e) {
          reject?.(e);
        }
      });
    },
    markWaiting,
  });
  if (stopped) stop();
  cancelWhenAllRemoved(indices, laterHooks, () => {
    stopOnce();
    markWaiting();
  });
  return resolutions;
}
