import { logger } from "../shared/logger";
import { LIBC, waitUntil } from "../shared/testSupport";
import { sleepMilliseconds } from "../shared/utils";
import { ModuleRegistry, moduleRegistry } from "./moduleRegistry";

function fakeModule(name: string, baseAddress: number, size = 0x1000): Module {
  return {
    name,
    path: `/lib/${name}`,
    base: ptr(baseAddress),
    size,
  } as unknown as Module;
}

function createHarness(initialModules: Module[] = []) {
  let callbacks: ModuleObserverCallbacks | undefined;
  let attachCalls = 0;
  const registry = new ModuleRegistry((cb) => {
    attachCalls++;
    callbacks = cb;
    for (const mod of initialModules) cb.onAdded?.(mod);
    return { detach() {} };
  });
  return {
    registry,
    get attachCalls() {
      return attachCalls;
    },
    emitAdded: (mod: Module) => callbacks!.onAdded!(mod),
    emitRemoved: (mod: Module) => callbacks!.onRemoved!(mod),
  };
}

describe("ModuleRegistry", () => {
  it("attaches once, seeds loaded modules, and does not replay them to listeners", async () => {
    const preloaded = fakeModule("libpreloaded.so", 0x10000);
    const harness = createHarness([preloaded]);
    const seenSync: string[] = [];
    const seenSettled: string[][] = [];

    const stopSync = harness.registry.onLoadSync((m) => seenSync.push(m.name));
    const stopSettled = harness.registry.onLoadSettled((mods) => seenSettled.push(mods.map((m) => m.name)), 20);
    try {
      expect([...harness.registry.modules()].map((m) => m.name)).toEqual(["libpreloaded.so"]);
      expect(harness.attachCalls).toBe(1);
      await sleepMilliseconds(50);
      expect(seenSync).toEqual([]);
      expect(seenSettled).toEqual([]);
    } finally {
      stopSync();
      stopSettled();
    }
  });

  it("dispatches loads in fixed order: loaded map -> ranges -> hooks -> settled", async () => {
    const harness = createHarness();
    const order: string[] = [];
    const late = fakeModule("liblate.so", 0x20000);

    // Register hooks and settled before ranges to verify phase ordering does not depend on registration order.
    const stopSettled = harness.registry.onLoadSettled((mods) => {
      order.push(`settled:${mods.map((m) => m.name).join(",")}`);
    }, 20);
    const stopHooks = harness.registry.onLoadSync((mod) => {
      const names = [...harness.registry.modules()].map((m) => m.name);
      order.push(`hooks:${mod.name}:inMap=${names.includes(mod.name)}`);
    }, "hooks");
    const stopRanges = harness.registry.onLoadSync((mod) => {
      const names = [...harness.registry.modules()].map((m) => m.name);
      order.push(`ranges:${mod.name}:inMap=${names.includes(mod.name)}`);
    }, "ranges");

    try {
      harness.emitAdded(late);
      expect(order).toEqual(["ranges:liblate.so:inMap=true", "hooks:liblate.so:inMap=true"]);

      await waitUntil(() => order.length === 3, "settled load callback");
      expect(order).toEqual(["ranges:liblate.so:inMap=true", "hooks:liblate.so:inMap=true", "settled:liblate.so"]);
    } finally {
      stopSettled();
      stopHooks();
      stopRanges();
    }
  });

  it("updates loaded modules, drops pending settled loads, and notifies onUnloadSync when a module unloads", async () => {
    const first = fakeModule("libfirst.so", 0x30000);
    const ephemeral = fakeModule("libephemeral.so", 0x40000);
    const harness = createHarness([first]);
    const unloaded: string[] = [];
    const settled: string[][] = [];

    const stopUnload = harness.registry.onUnloadSync((mod) => {
      const names = [...harness.registry.modules()].map((m) => m.name);
      unloaded.push(`${mod.name}:inMap=${names.includes(mod.name)}`);
    });
    const stopSettled = harness.registry.onLoadSettled((mods) => settled.push(mods.map((m) => m.name)), 30);

    try {
      harness.emitAdded(ephemeral);
      harness.emitRemoved(ephemeral);
      harness.emitRemoved(first);

      expect([...harness.registry.modules()]).toEqual([]);
      expect(unloaded).toEqual(["libephemeral.so:inMap=false", "libfirst.so:inMap=false"]);
      // Longer than the settled load would have taken.
      await sleepMilliseconds(70);
      expect(settled).toEqual([]);
    } finally {
      stopUnload();
      stopSettled();
    }
  });

  it("batches bursty settled loads, isolates listener errors, and skips loads from while unregistered", async () => {
    const harness = createHarness();
    let failingCalls = 0;
    const received: string[][] = [];
    let removedCalls = 0;

    const stopFailing = harness.registry.onLoadSettled(() => {
      failingCalls++;
      throw new Error("listener failed");
    }, 25);
    const stopFirst = harness.registry.onLoadSettled((mods) => received.push(mods.map((m) => m.name)), 25);
    const stopRemoved = harness.registry.onLoadSettled(() => removedCalls++, 25);
    stopRemoved();

    const errorSpy = spyOn(logger, "error");
    try {
      harness.emitAdded(fakeModule("liba.so", 0x50000));
      harness.emitAdded(fakeModule("libb.so", 0x60000));
      await waitUntil(() => received.length === 1, "batched settled load");
      await sleepMilliseconds(50);

      expect([failingCalls, removedCalls]).toEqual([1, 0]);
      expect(received).toEqual([["liba.so", "libb.so"]]);
      expect(errorSpy.mock.calls.map(([msg]) => String(msg))).toEqual(["Failed to look up classes after a module loaded: Error: listener failed"]);

      stopFailing();
      stopFirst();
      harness.emitAdded(fakeModule("libunregistered.so", 0x70000));

      const later: string[][] = [];
      const stopSecond = harness.registry.onLoadSettled((mods) => later.push(mods.map((m) => m.name)), 25);
      try {
        await sleepMilliseconds(60);
        expect(later).toEqual([]);

        harness.emitAdded(fakeModule("libafter.so", 0x80000));
        await waitUntil(() => later.length === 1, "settled load after re-subscribing");
        expect(later).toEqual([["libafter.so"]]);
      } finally {
        stopSecond();
      }
    } finally {
      errorSpy.mockRestore();
      stopFailing();
      stopFirst();
    }
  });

  it("looks up live process modules by address", () => {
    const libc = Process.getModuleByName(LIBC);
    expect(moduleRegistry.findByAddress(libc.base)?.path).toBe(libc.path);
    expect(moduleRegistry.moduleMap().has(libc.base)).toBe(true);
    expect(moduleRegistry.findByAddress(ptr(0))).toBeNull();
  });
});
