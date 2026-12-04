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
    moduleLoads.onLoad(() => {
      failing++;
      throw new Error("listener failed");
    });
    moduleLoads.onLoad(() => calls++);
    const remove = moduleLoads.onLoad(() => removedCalls++);
    remove();
    // attaching the module observer reports the loaded modules
    await until(() => calls > 0);
    failing = calls = 0;
    const errorSpy = spyOn(logger, "error");
    try {
      // two loads in a row, before the listeners run
      loadAnotherModule();
      loadAnotherModule();
      await until(() => calls > 0);
      // the time another call would come
      await sleepMilliseconds(200);

      expect([failing, calls, removedCalls]).toEqual([1, 1, 0]);
      expect(errorSpy.mock.calls.map(([message]) => String(message))).toEqual([
        "Failed to look up classes after a module loaded: Error: listener failed",
      ]);
    } finally {
      errorSpy.mockRestore();
    }
  });
});
