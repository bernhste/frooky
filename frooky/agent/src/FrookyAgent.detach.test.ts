import type { BaseEvent } from "./shared/event/baseEvent";
import type { Hook } from "./shared/hook/hook";
import type { HookProgress } from "./shared/hook/hookDescriptions";
import type { HookManager } from "./shared/hook/hookManager";
import { logger } from "./shared/logger";
import { ImmediateReadiness } from "./shared/platform";
import { runOnNewThread } from "./shared/testSupport";
import {
  TestEvent,
  fakeHook,
  fakePlatformHookManager,
  fakeResolvingHookManager,
  fakeNormalizeCollection,
  createdAgents,
  createAgent,
  makeConfig,
  useLoggerSpies,
} from "./frookyAgentTestSupport";

describe("FrookyAgent", () => {
  useLoggerSpies();

  describe("prepareDetach()", () => {
    it("unhooks managers, flushes remaining buffered events, and stops the event sender", async () => {
      const sentBatches: BaseEvent[][] = [];
      const rawManager = fakePlatformHookManager();
      const { agent } = createAgent(
        fakeNormalizeCollection(),
        rawManager as unknown as HookManager<any, any, any>,
        undefined,
        ImmediateReadiness,
        (events) => sentBatches.push(events),
      );

      const event1 = new TestEvent("buffered-1");
      const event2 = new TestEvent("buffered-2");
      agent.addEventToLog(event1);
      agent.addEventToLog(event2);
      expect(sentBatches).toEqual([]);

      await agent.prepareDetach();

      expect(rawManager.prepareDetach).toHaveBeenCalledTimes(1);
      expect(sentBatches).toEqual([[event1, event2]]);

      // sender interval is stopped so later events are not sent automatically
      agent.addEventToLog(new TestEvent("after-detach"));
      await new Promise((r) => setTimeout(r, 150));
      expect(sentBatches).toEqual([[event1, event2]]);
    });

    it("flushes pending app-thread console logs before resolving", async () => {
      const consoleLogSpy = spyOn(console, "log").mockImplementation(() => {});
      const rawManager = fakePlatformHookManager();
      createAgent(fakeNormalizeCollection(), rawManager as unknown as HookManager<any, any, any>, undefined, ImmediateReadiness, () => {}, "info");
      const agent = createdAgents[createdAgents.length - 1];
      consoleLogSpy.mockClear();

      runOnNewThread(() => {
        logger.info("app-thread-log");
      });
      expect(consoleLogSpy).not.toHaveBeenCalled();

      await agent.prepareDetach();

      expect(consoleLogSpy).toHaveBeenCalledWith("app-thread-log");
      consoleLogSpy.mockRestore();
    });

    it("keeps multiple FrookyAgent instances isolated with independent event senders", async () => {
      const sentA: BaseEvent[] = [];
      const sentB: BaseEvent[] = [];
      const { agent: agentA } = createAgent(
        fakeNormalizeCollection(),
        fakePlatformHookManager() as unknown as HookManager<any, any, any>,
        undefined,
        ImmediateReadiness,
        (events) => sentA.push(...events),
      );
      const { agent: agentB } = createAgent(
        fakeNormalizeCollection(),
        fakePlatformHookManager() as unknown as HookManager<any, any, any>,
        undefined,
        ImmediateReadiness,
        (events) => sentB.push(...events),
      );

      const eventA = new TestEvent("from-a");
      const eventB = new TestEvent("from-b");
      agentA.addEventToLog(eventA);
      agentB.addEventToLog(eventB);

      await agentA.prepareDetach();
      expect(sentA).toEqual([eventA]);
      // detaching agentA does not flush or stop agentB
      expect(sentB).toEqual([]);

      await agentB.prepareDetach();
      expect(sentB).toEqual([eventB]);
    });

    it("flushes a scheduled progress report before detaching", async () => {
      const reports: HookProgress[] = [];
      const rawManager = fakeResolvingHookManager();
      rawManager.resolveHooks.mockImplementationOnce(async () => [[fakeHook()]]);
      const { agent } = createAgent(
        fakeNormalizeCollection([{ javaClass: "com.example.A", method: "one" }]),
        rawManager as unknown as HookManager<any, any, any>,
        (progress) => reports.push(progress),
      );

      await agent.loadFrookyConfig(makeConfig(), "hooks.yaml");
      expect(reports).toEqual([]);

      await agent.prepareDetach();

      expect(reports).toEqual([{ hooked: 1, resolving: 0, waiting: 0, notFound: 0 }]);
    });

    it("checkFrookyConfigs() resolves declarations without registering hooks", async () => {
      const rawManager = fakeResolvingHookManager();
      const pending = new Promise<Hook[] | null>(() => {});
      rawManager.resolveHooks.mockImplementationOnce(async () => [[fakeHook()], { waiting: pending }, null]);
      const declarations = [
        { javaClass: "com.example.A", method: "found" },
        { javaClass: "com.example.B", method: "late" },
        { javaClass: "com.example.A", method: "missing" },
      ];
      const { agent } = createAgent(fakeNormalizeCollection(declarations), rawManager as unknown as HookManager<any, any, any>);

      const checked = await agent.checkFrookyConfigs([makeConfig()], ["a/b.yaml"]);

      expect(rawManager.registerHooks).not.toHaveBeenCalled();
      expect(checked).toEqual([
        { config: "a/b.yaml", target: "com.example.A.found", state: "resolved" },
        { config: "a/b.yaml", target: "com.example.B.late", state: "waiting" },
        { config: "a/b.yaml", target: "com.example.A.missing", state: "notFound" },
      ]);
    });
  });
});
