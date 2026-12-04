import { isJsThread, runOnJsThread, setTimeoutOnJsThread } from "./jsThread";
import { runOnNewThread, waitUntil } from "./testSupport";

describe("jsThread", () => {
  it("tells the JS thread from other threads", () => {
    let onOtherThread: boolean | undefined;
    runOnNewThread(() => (onOtherThread = isJsThread()));

    expect(isJsThread()).toBe(true);
    expect(onOtherThread).toBe(false);
  });

  describe("setTimeoutOnJsThread()", () => {
    it("runs the callback after the delay when called on the JS thread", async () => {
      let ran = false;
      setTimeoutOnJsThread(() => (ran = true), 30);

      expect(ran).toBe(false);
      await waitUntil(() => ran, "the callback");
    });

    it("runs the callback on the JS thread when called on another thread", async () => {
      let ranOnJsThread: boolean | undefined;
      runOnNewThread(() => setTimeoutOnJsThread(() => (ranOnJsThread = isJsThread()), 0));

      await waitUntil(() => ranOnJsThread !== undefined, "the callback");
      expect(ranOnJsThread).toBe(true);
    });
  });

  describe("runOnJsThread()", () => {
    it("runs asynchronously on the JS thread when called on the JS thread", async () => {
      let ran = false;
      let ranOnJsThread: boolean | undefined;
      runOnJsThread(() => {
        ran = true;
        ranOnJsThread = isJsThread();
      });

      expect(ran).toBe(false);
      await waitUntil(() => ran, "the callback");
      expect(ranOnJsThread).toBe(true);
    });

    it("runs on the JS thread when called on another thread", async () => {
      let ranOnJsThread: boolean | undefined;
      runOnNewThread(() => runOnJsThread(() => (ranOnJsThread = isJsThread())));

      await waitUntil(() => ranOnJsThread !== undefined, "the callback");
      expect(ranOnJsThread).toBe(true);
    });
  });
});

export {};
