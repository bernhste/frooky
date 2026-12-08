import { logger } from "../shared/logger";
import { waitUntil } from "../shared/testSupport";
import { sleepMilliseconds } from "../shared/utils";
import { ModuleLoads } from "./moduleLoads";
import { loadAnotherModule } from "./testModules";

// until `done`, see waitUntil()
function until(done: () => boolean): Promise<void> {
  return waitUntil(done, "the module load to be handled");
}

describe("ModuleLoads", () => {
  it("calls each listener once after modules loaded, also when one throws, and no removed listener", async () => {
    const moduleLoads = new ModuleLoads();
    let failing = 0;
    let calls = 0;
    let removedCalls = 0;
    const removeFailing = moduleLoads.onLoad(() => {
      failing++;
      throw new Error("listener failed");
    });
    const removeCalls = moduleLoads.onLoad(() => calls++);
    const remove = moduleLoads.onLoad(() => removedCalls++);
    remove();
    const errorSpy = spyOn(logger, "error");
    try {
      // Attaching the module observer reports the loaded modules.
      await until(() => calls > 0);
      failing = calls = 0;
      errorSpy.mockClear();
      // Two loads in a row, before the listeners run.
      loadAnotherModule();
      loadAnotherModule();
      await until(() => calls > 0);
      // Wait past SETTLE_MS so any duplicate call would arrive.
      await sleepMilliseconds(200);

      expect([failing, calls, removedCalls]).toEqual([1, 1, 0]);
      expect(errorSpy.mock.calls.map(([message]) => String(message))).toEqual([
        "Failed to look up classes after a module loaded: Error: listener failed",
      ]);
    } finally {
      errorSpy.mockRestore();
      removeFailing();
      removeCalls();
    }
  });

  it("passes no module that was loaded before a listener is added again after the last one was removed", async () => {
    const moduleLoads = new ModuleLoads();
    let firstCalls = 0;
    const removeFirst = moduleLoads.onLoad(() => firstCalls++);
    // Attaching the module observer reports the loaded modules.
    await until(() => firstCalls > 0);
    removeFirst();

    const loadedWhileUnregistered = loadAnotherModule();
    const loadedBefore = new Set([...Process.enumerateModules().map(({ path }) => path), loadedWhileUnregistered.path]);
    const calls: string[][] = [];
    const removeSecond = moduleLoads.onLoad((addedModules) => calls.push(addedModules.map(({ path }) => path)));
    try {
      // Wait past SETTLE_MS; Accessibility may still load new .axbundle images in the background, so check against loadedBefore.
      await sleepMilliseconds(200);
      expect(calls.flat().filter((path) => loadedBefore.has(path))).toEqual([]);

      calls.length = 0;
      const loaded = loadAnotherModule();
      await until(() => calls.some((paths) => paths.includes(loaded.path)));

      expect(calls.flat()).toContain(loaded.path);
      expect(calls.flat().filter((path) => loadedBefore.has(path))).toEqual([]);
    } finally {
      removeSecond();
    }
  });
});
