import Java from "frida-java-bridge";
import type { AgentContext, HoldBackContext } from "../shared/hook/agentContext";
import { logger } from "../shared/logger";
import type { PlatformStackTrace } from "../shared/platformStackTrace";
import { settledState, signal } from "../shared/testSupport";
import type { JavaHookManager } from "./hook/javaHookManager";
import { Gate, holdBackUntil, TargetReady } from "./targetReady";
import { createTestHookManager } from "./hook/testHookManager";

const stackTrace: PlatformStackTrace = { build: () => ({ javaStackTrace: [], nativeStackTrace: [] }) };

// runs fn on the app's main thread
function onMainThread<T>(fn: () => T): Promise<T> {
  return new Promise((resolve, reject) => {
    Java.perform(() => {
      Java.scheduleOnMainThread(() => {
        try {
          resolve(fn());
        } catch (e) {
          reject(e);
        }
      });
    });
  });
}

describe("Gate", () => {
  it("lets a thread wait until it is opened, while the agent's own thread keeps running", async () => {
    const gate = new Gate();
    const entered = signal();
    const waited = onMainThread(() => {
      entered.resolve();
      gate.wait();
    });
    const waiting = settledState(waited);

    await entered.promise;
    // the main thread is in wait() and only open() lets it go
    expect(waiting.settled).toBe(false);
    expect(gate.isOpen).toBe(false);

    gate.open();
    await waited;
    expect(gate.isOpen).toBe(true);
  });

  it("doesn't wait once it is open, on any number of threads", async () => {
    const gate = new Gate();
    gate.open();

    gate.wait();
    await onMainThread(() => gate.wait());
    await onMainThread(() => gate.wait());
  });
});

// These hook java.lang.Integer.reverse(int), which only the test calls, and revert their hooks.
describe("JavaHookManager.holdBack() with a Gate", () => {
  it("holds a call of the method back on its thread until the gate opens", async () => {
    const manager = createTestHookManager(stackTrace, {} as AgentContext);
    const gate = new Gate();
    const entered = signal();
    const reverse = Java.use("java.lang.Integer").reverse.overload("int");
    try {
      manager.holdBack(reverse, "reverse", () => {
        entered.resolve();
        gate.wait();
      });
      const called = onMainThread(() => Java.use("java.lang.Integer").reverse(1));
      const call = settledState(called);

      await entered.promise;
      expect(call.settled).toBe(false);

      gate.open();
      expect(await called).toBe(-2147483648);
    } finally {
      gate.open();
      await manager.prepareDetach();
    }
  });
});

// These hold back java.lang.Integer.reverse(int), which only the test calls.
describe("holdBackUntil()", () => {
  // `entered` resolves once a call waits in what holdBackUntil() installed
  function setup() {
    const manager = createTestHookManager(stackTrace, {} as AgentContext);
    const reverse = Java.use("java.lang.Integer").reverse.overload("int");
    const called = () => onMainThread(() => Java.use("java.lang.Integer").reverse(1));
    const entered = signal();
    const holdBack = manager.holdBack.bind(manager);
    const holdBackSpy = spyOn(manager, "holdBack").mockImplementation((method: Java.Method, methodName: string, wait: () => void) =>
      holdBack(method, methodName, () => {
        entered.resolve();
        wait();
      }),
    );
    return { manager, reverse, called, entered, holdBackSpy };
  }

  it("holds the calls back until `handled` resolves, then unhooks the method", async () => {
    const { manager, reverse, called, entered, holdBackSpy } = setup();
    const handled = signal();
    try {
      holdBackUntil(manager, [reverse], "reverse", handled.promise);
      const call = called();
      const state = settledState(call);
      await entered.promise;
      expect(state.settled).toBe(false);

      handled.resolve();
      expect(await call).toBe(-2147483648);
      // unhooked before the call went on
      expect(reverse.implementation).toBeNull();
    } finally {
      handled.resolve();
      holdBackSpy.mockRestore();
      await manager.prepareDetach();
    }
  });

  it("lets the calls go on and unhooks the method when `handled` rejects", async () => {
    const { manager, reverse, called, holdBackSpy } = setup();
    const logged = signal<string>();
    const errorSpy = spyOn(logger, "error").mockImplementation((message: string) => logged.resolve(message));
    try {
      holdBackUntil(manager, [reverse], "reverse", Promise.reject(new Error("prepare() failed")));

      // whether the call came before or after the rejection: it goes on, on an unhooked method
      expect(await called()).toBe(-2147483648);
      expect(reverse.implementation).toBeNull();
      expect(await logged.promise).toBe("Error while installing the hooks that waited for targetReady: Error: prepare() failed");
    } finally {
      errorSpy.mockRestore();
      holdBackSpy.mockRestore();
      await manager.prepareDetach();
    }
  });

  it("lets the calls go on and unhooks the method after the timeout when `handled` doesn't settle", async () => {
    const { manager, reverse, called, entered, holdBackSpy } = setup();
    const order: string[] = [];
    const warnSpy = spyOn(logger, "warn").mockImplementation((message: string) => order.push(message));
    try {
      holdBackUntil(manager, [reverse], "reverse", new Promise<void>(() => {}), 300);
      const call = called().then((value) => {
        order.push("returned");
        return value;
      });
      await entered.promise;

      expect(await call).toBe(-2147483648);
      expect(reverse.implementation).toBeNull();
      // held back until the timeout let it go
      expect(order).toEqual(["The hooks that waited for targetReady aren't installed after 300 ms, the app starts without them", "returned"]);
    } finally {
      warnSpy.mockRestore();
      holdBackSpy.mockRestore();
      await manager.prepareDetach();
    }
  });
});

describe("TargetReady", () => {
  it("resolves right away in an app that is already running, and holds nothing back", async () => {
    const targetReady = new TargetReady();
    await targetReady.promise;
    expect(targetReady.isReady).toBe(true);
    const manager = createTestHookManager(stackTrace, {} as AgentContext);
    const loadedApk = Java.use("android.app.LoadedApk");
    const methodName = "makeApplicationInner" in loadedApk ? "makeApplicationInner" : "makeApplication";

    targetReady.holdBackApp(manager, new Promise<void>(() => {}));

    for (const overload of loadedApk[methodName].overloads) expect(overload.implementation).toBeNull();
  });

  it("forwards agent.hookManager('java') and agent.whenTargetReadyHandled() from holdBack()", () => {
    const targetReady = new TargetReady();
    const calls: unknown[][] = [];
    const holdBackAppSpy = spyOn(targetReady, "holdBackApp").mockImplementation((...args: unknown[]) => calls.push(args));
    try {
      const manager = {} as JavaHookManager;
      const handled = Promise.resolve();
      const agent = {
        hookManager: (kind: string) => (kind === "java" ? manager : undefined),
        whenTargetReadyHandled: () => handled,
      } as unknown as HoldBackContext;

      targetReady.holdBack(agent);

      expect(calls).toEqual([[manager, handled]]);
    } finally {
      holdBackAppSpy.mockRestore();
    }
  });
});
