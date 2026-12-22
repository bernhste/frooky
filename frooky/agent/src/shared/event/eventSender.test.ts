import { SEND_INTERVAL_MS } from "../defaultValues";
import { isJsThread } from "../jsThread";
import { BaseEvent } from "./baseEvent";
import type { EventSenderOptions } from "./eventSender";
import { EventSender, serializeEvents } from "./eventSender";
import { HookEvent } from "./hookEvent";
import { runOnNewThread, waitUntil } from "../testSupport";

class TestEvent extends BaseEvent {
  readonly type = "test-event";

  constructor(public readonly value: string) {
    super();
  }
}

function pushAll(sender: EventSender, events: BaseEvent[]): void {
  for (const event of events) sender.push(event);
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("EventSender", () => {
  const senders: EventSender[] = [];

  function createSender(options: EventSenderOptions = {}): EventSender {
    const sender = new EventSender(options);
    senders.push(sender);
    return sender;
  }

  afterEach(() => {
    for (const sender of senders.splice(0)) sender.stop();
  });

  it("numbers events in the order of their creation and keeps the time of their creation", async () => {
    const before = Date.now();
    const [first, second] = [new TestEvent("a"), new TestEvent("b")];
    const after = Date.now();
    await wait(5);

    expect(second.id > first.id).toBe(true);
    expect(first.id).toBe(first.id);
    const time = Date.parse(first.timestamp);
    expect(time >= before && time <= after).toBe(true);
  });

  describe("periodic flushing", () => {
    it("does nothing while the queue is empty", async () => {
      const sendSpy = fn();
      const sender = createSender({ sendIntervalMs: 10, sendFn: sendSpy });

      sender.start();
      await wait(30);

      expect(sendSpy).not.toHaveBeenCalled();
    });

    it("sends and drains a single queued event on the configured interval", async () => {
      const sendSpy = fn();
      const event = new TestEvent("hello");
      const sender = createSender({ sendIntervalMs: 10, sendFn: sendSpy });
      sender.push(event);

      sender.start();
      await waitUntil(() => sendSpy.mock.calls.length > 0, "a send");

      expect(sendSpy).toHaveBeenCalledWith([event]);
      expect(sender.size).toBe(0);
    });

    it("batches all events queued since the previous tick into a single send call", async () => {
      const sendSpy = fn();
      const eventA = new TestEvent("a");
      const eventB = new TestEvent("b");
      const sender = createSender({ sendIntervalMs: 30, sendFn: sendSpy });

      sender.start();
      pushAll(sender, [eventA, eventB]);
      await waitUntil(() => sendSpy.mock.calls.length > 0, "a send");

      expect(sendSpy.mock.calls[0]).toEqual([[eventA, eventB]]);
      expect(sender.size).toBe(0);
    });

    it("uses the default send interval when none is provided", async () => {
      const sendSpy = fn();
      const event = new TestEvent("default-interval");
      const sender = createSender({ sendFn: sendSpy });
      sender.push(event);

      sender.start();
      await wait(SEND_INTERVAL_MS - 50);
      expect(sendSpy).not.toHaveBeenCalled();

      await waitUntil(() => sendSpy.mock.calls.length > 0, "a send");
      expect(sendSpy).toHaveBeenCalledWith([event]);
    });

    it("sends remaining events on interval even if batchSize was not reached", async () => {
      const sendSpy = fn();
      const event = new TestEvent("small-batch");
      const sender = createSender({ sendIntervalMs: 20, sendFn: sendSpy, batchSize: 10 });

      sender.start();
      sender.push(event);
      expect(sendSpy).not.toHaveBeenCalled();

      await waitUntil(() => sendSpy.mock.calls.length > 0, "a send");
      expect(sendSpy).toHaveBeenCalledWith([event]);
      expect(sender.size).toBe(0);
    });
  });

  describe("asynchronous batch flushing", () => {
    it("does not invoke sendFn synchronously on push() when batchSize is reached, and flushes asynchronously on the JS thread", async () => {
      const threads: boolean[] = [];
      const sendSpy = fn((_events: BaseEvent[]) => {
        threads.push(isJsThread());
      });
      const eventA = new TestEvent("a");
      const eventB = new TestEvent("b");
      const sender = createSender({ sendIntervalMs: 5000, sendFn: sendSpy, batchSize: 2 });

      sender.start();
      sender.push(eventA);
      expect(sendSpy).not.toHaveBeenCalled();

      sender.push(eventB);
      // never synchronous on the caller's stack
      expect(sendSpy).not.toHaveBeenCalled();

      await waitUntil(() => sendSpy.mock.calls.length > 0, "a send");
      expect(sendSpy).toHaveBeenCalledWith([eventA, eventB]);
      expect(threads).toEqual([true]);
      expect(sender.size).toBe(0);
    });

    it("flushes on the JS thread when batchSize is reached from an app thread", async () => {
      let calledOnAppThread = false;
      const flushThreads: boolean[] = [];
      const sendSpy = fn((_events: BaseEvent[]) => {
        flushThreads.push(isJsThread());
      });
      const eventA = new TestEvent("a");
      const eventB = new TestEvent("b");
      const sender = createSender({ sendIntervalMs: 5000, sendFn: sendSpy, batchSize: 2 });
      sender.start();

      runOnNewThread(() => {
        pushAll(sender, [eventA, eventB]);
        calledOnAppThread = sendSpy.mock.calls.length > 0;
      });

      expect(calledOnAppThread).toBe(false);
      await waitUntil(() => sendSpy.mock.calls.length > 0, "a send");

      expect(sendSpy).toHaveBeenCalledWith([eventA, eventB]);
      expect(flushThreads).toEqual([true]);
      expect(sender.size).toBe(0);
    });

    it("sends in chunks of batchSize when more events than batchSize are queued", async () => {
      const sendSpy = fn();
      const eventA = new TestEvent("a");
      const eventB = new TestEvent("b");
      const eventC = new TestEvent("c");
      const sender = createSender({ sendIntervalMs: 5000, sendFn: sendSpy, batchSize: 2 });

      sender.start();
      pushAll(sender, [eventA, eventB, eventC]);
      expect(sendSpy).not.toHaveBeenCalled();

      await waitUntil(() => sendSpy.mock.calls.length > 0, "a send");
      expect(sendSpy.mock.calls).toEqual([[[eventA, eventB]]]);
      expect(sender.size).toBe(1);
    });

    it("schedules a flush on start() if pre-existing events already reach batchSize", async () => {
      const sendSpy = fn();
      const eventA = new TestEvent("a");
      const eventB = new TestEvent("b");
      const sender = createSender({ sendIntervalMs: 5000, sendFn: sendSpy, batchSize: 2 });
      pushAll(sender, [eventA, eventB]);

      sender.start();
      expect(sendSpy).not.toHaveBeenCalled();

      await waitUntil(() => sendSpy.mock.calls.length > 0, "a send");
      expect(sendSpy).toHaveBeenCalledWith([eventA, eventB]);
      expect(sender.size).toBe(0);
    });

    it("drains a high-volume burst in batches without losing order or events", async () => {
      const received: string[] = [];
      const batchSizes: number[] = [];
      const sendSpy = fn((events: BaseEvent[]) => {
        batchSizes.push(events.length);
        for (const event of events) received.push((event as TestEvent).value);
      });
      const sender = createSender({ sendIntervalMs: 5000, sendFn: sendSpy, batchSize: 50, maxQueueSize: 2000 });
      sender.start();

      const total = 1000;
      for (let i = 0; i < total; i++) {
        sender.push(new TestEvent(`event-${i}`));
      }
      expect(sendSpy).not.toHaveBeenCalled();

      await waitUntil(() => received.length === total, "every event");
      expect(sender.size).toBe(0);
      expect(sender.droppedCount).toBe(0);
      expect(received).toHaveLength(total);
      for (const size of batchSizes) expect(size).toBe(50);
      expect(received[0]).toBe("event-0");
      expect(received[total - 1]).toBe(`event-${total - 1}`);
      for (let i = 0; i < total; i++) {
        if (received[i] !== `event-${i}`) throw new Error(`Out of order at ${i}: ${received[i]}`);
      }
    });
  });

  describe("several busy threads", () => {
    it("lets other threads and timers run between batches once the time budget of a flush is used up", async () => {
      const order: string[] = [];
      const sendFn = (): void => {
        order.push("send");
        setTimeout(() => order.push("other"), 0);
      };
      const sender = createSender({ sendIntervalMs: 5000, sendFn, batchSize: 2, flushBudgetMs: 0 });

      sender.start();
      pushAll(
        sender,
        ["1", "2", "3", "4", "5", "6"].map((value) => new TestEvent(value)),
      );
      await waitUntil(() => order.length === 6, "every batch");

      expect(order).toEqual(["send", "other", "send", "other", "send", "other"]);
      expect(sender.size).toBe(0);
    });

    it("flushNow() sends everything whatever the time budget", () => {
      const sendSpy = fn();
      const sender = createSender({ sendFn: sendSpy, batchSize: 1, flushBudgetMs: 0 });
      pushAll(sender, [new TestEvent("a"), new TestEvent("b"), new TestEvent("c")]);

      sender.flushNow();

      expect(sendSpy).toHaveBeenCalledTimes(3);
      expect(sender.size).toBe(0);
    });

    it("pauses an app thread, not the JS thread, for every event while the queue is at least half full", async () => {
      const pauseFn = fn();
      const sender = createSender({ sendIntervalMs: 5000, sendFn: fn(), batchSize: 1, maxQueueSize: 8, pauseFn });
      const pushFour = (): void => pushAll(sender, [new TestEvent("a"), new TestEvent("b"), new TestEvent("c"), new TestEvent("d")]);

      sender.start();
      pushFour();
      pushFour();
      expect(pauseFn).not.toHaveBeenCalled();
      sender.flushNow();

      let pausesWhileHalfEmpty = -1;
      runOnNewThread(() => {
        pushFour();
        pausesWhileHalfEmpty = pauseFn.mock.calls.length;
        pushFour();
      });

      expect(pausesWhileHalfEmpty).toBe(0);
      expect(pauseFn).toHaveBeenCalledTimes(4);
    });

    it("pauses the app threads for a moment every few milliseconds while they record many events", async () => {
      let pauses = 0;
      const sender = createSender({ sendIntervalMs: 5000, sendFn: fn(), batchSize: 10, maxQueueSize: 1_000_000, pauseFn: () => pauses++ });
      const event = new TestEvent("a");
      const pushFor = (ms: number, pushesAtOnce: number): void =>
        runOnNewThread(() => {
          for (const end = Date.now() + ms; Date.now() < end;) {
            for (let i = 0; i < pushesAtOnce; i++) sender.push(event);
            if (pushesAtOnce === 1) Thread.sleep(0.002);
          }
        });

      sender.start();
      pushFor(150, 1);
      expect(pauses).toBe(0);

      pushFor(150, 1000);
      expect(pauses).toBeGreaterThan(0);
    });

    it("doesn't pause an app thread if nothing can be sent", () => {
      const pauseFn = fn();
      const sendFn = (): void => {
        throw new Error("transport closed");
      };
      const errorSpy = spyOn(console, "error").mockImplementation(() => {});
      const pushThree = (sender: EventSender): void =>
        runOnNewThread(() => pushAll(sender, [new TestEvent("a"), new TestEvent("b"), new TestEvent("c")]));

      const stopped = createSender({ sendFn: fn(), batchSize: 1, maxQueueSize: 2, pauseFn });
      pushThree(stopped);
      const failing = createSender({ sendIntervalMs: 5000, sendFn, batchSize: 1, maxQueueSize: 2, pauseFn });
      failing.push(new TestEvent("first"));
      failing.start();
      failing.flushNow();
      pushThree(failing);

      expect(pauseFn).not.toHaveBeenCalled();
      errorSpy.mockRestore();
    });
  });

  describe("error handling and bounded queue", () => {
    it("keeps failed events at the front of the queue and delivers them in order once sendFn recovers", async () => {
      let shouldFail = true;
      const delivered: string[] = [];
      const sendSpy = fn((events: BaseEvent[]) => {
        if (shouldFail) throw new Error("boom");
        for (const event of events) delivered.push((event as TestEvent).value);
      });
      const errorSpy = spyOn(console, "error").mockImplementation(() => {});
      const sender = createSender({ sendIntervalMs: 15, sendFn: sendSpy, batchSize: 2 });

      sender.start();
      sender.push(new TestEvent("first"));
      await waitUntil(() => sendSpy.mock.calls.length > 0, "a send");

      expect(sender.size).toBe(1);
      expect(errorSpy).toHaveBeenCalled();

      sender.push(new TestEvent("second"));
      shouldFail = false;
      await waitUntil(() => delivered.length === 2, "both events");

      expect(delivered).toEqual(["first", "second"]);
      expect(sender.size).toBe(0);
      errorSpy.mockRestore();
    });

    it("caps buffered events at maxQueueSize and drops excess events under persistent sendFn failures", async () => {
      const sendSpy = fn(() => {
        throw new Error("transport closed");
      });
      const errorSpy = spyOn(console, "error").mockImplementation(() => {});
      const sender = createSender({ sendIntervalMs: 5000, sendFn: sendSpy, batchSize: 2, maxQueueSize: 4 });

      sender.start();
      pushAll(sender, [new TestEvent("1"), new TestEvent("2")]);
      await waitUntil(() => sendSpy.mock.calls.length > 0, "a send");
      const callsAfterFirstFailure = sendSpy.mock.calls.length;
      expect(callsAfterFirstFailure).toBe(1);

      // while backed off, pushing past maxQueueSize does not schedule more immediate flushes and bounds the queue
      pushAll(sender, [new TestEvent("3"), new TestEvent("4"), new TestEvent("5"), new TestEvent("6")]);
      await wait(30);

      expect(sendSpy).toHaveBeenCalledTimes(callsAfterFirstFailure);
      expect(sender.size).toBe(4);
      expect(sender.droppedCount).toBe(2);

      // flushing reports the drop count on the JS thread and delivers the retained events once sendFn works
      const delivered: string[] = [];
      sendSpy.mockImplementation((events: BaseEvent[]) => {
        for (const event of events) delivered.push((event as TestEvent).value);
      });
      sender.flushNow();

      expect(delivered).toEqual(["1", "2", "3", "4"]);
      expect(sender.size).toBe(0);
      expect(errorSpy).toHaveBeenCalledWith("Dropped 2 events because the event queue reached its limit of 4");
      errorSpy.mockRestore();
    });
  });

  describe("flushNow() and stop()", () => {
    it("flushNow() synchronously drains all remaining events in batches", () => {
      const sendSpy = fn();
      const eventA = new TestEvent("a");
      const eventB = new TestEvent("b");
      const eventC = new TestEvent("c");
      const sender = createSender({ sendIntervalMs: 5000, sendFn: sendSpy, batchSize: 2 });

      pushAll(sender, [eventA, eventB, eventC]);
      sender.flushNow();

      expect(sendSpy.mock.calls).toEqual([[[eventA, eventB]], [[eventC]]]);
      expect(sender.size).toBe(0);
    });

    it("stop() can be called before start() without throwing", () => {
      const sender = createSender({ sendFn: fn() });
      expect(() => sender.stop()).not.toThrow();
    });

    it("stop() cancels both the periodic interval and any pending batch flush", async () => {
      const sendSpy = fn();
      const sender = createSender({ sendIntervalMs: 10, sendFn: sendSpy, batchSize: 2 });

      sender.start();
      pushAll(sender, [new TestEvent("a"), new TestEvent("b")]);
      sender.stop();
      sender.push(new TestEvent("late"));
      await wait(35);

      expect(sendSpy).not.toHaveBeenCalled();
      expect(sender.size).toBe(3);
    });

    it("allows starting again after stopping", async () => {
      const sendSpy = fn();
      const sender = createSender({ sendIntervalMs: 10, sendFn: sendSpy });

      sender.start();
      sender.stop();
      const event = new TestEvent("after-restart");
      sender.push(event);
      sender.start();
      await waitUntil(() => sendSpy.mock.calls.length > 0, "a send");

      expect(sendSpy).toHaveBeenCalledWith([event]);
    });

    it("supports multiple independent EventSender instances simultaneously", async () => {
      const sendSpyA = fn();
      const sendSpyB = fn();
      const eventA = new TestEvent("a");
      const eventB = new TestEvent("b");
      const senderA = createSender({ sendIntervalMs: 10, sendFn: sendSpyA });
      const senderB = createSender({ sendIntervalMs: 10, sendFn: sendSpyB });

      senderA.start();
      senderB.start();
      senderA.push(eventA);
      senderB.push(eventB);
      await waitUntil(() => sendSpyA.mock.calls.length > 0 && sendSpyB.mock.calls.length > 0, "a send of both senders");

      expect(sendSpyA).toHaveBeenCalledWith([eventA]);
      expect(sendSpyB).toHaveBeenCalledWith([eventB]);
    });
  });

  describe("serializeEvents()", () => {
    it("writes one JSON line per event", () => {
      const lines = serializeEvents([new TestEvent("a"), new TestEvent("b")]).split("\n");

      expect(lines).toHaveLength(3);
      expect(JSON.parse(lines[0]).value).toBe("a");
      expect(JSON.parse(lines[1]).value).toBe("b");
      expect(lines[2]).toBe("");
    });

    class SampleHookEvent extends HookEvent {
      readonly type = "hook-java";

      protected targetFields(): Record<string, unknown> {
        return { javaClass: "com.example.Foo", method: "bar" };
      }

      describeTarget(): string {
        return "com.example.Foo.bar";
      }
    }

    it("drops an event that can't be serialized and keeps the others", () => {
      const errorSpy = spyOn(console, "error").mockImplementation(() => {});
      // like the wrapper of a Java object, whose serialization calls into the Java VM and fails
      const unserializable = new SampleHookEvent(undefined, {
        type: "java.lang.Object",
        value: {
          toJSON: () => {
            throw new Error("expected a pointer");
          },
        },
      });

      const ndjson = serializeEvents([new TestEvent("first"), unserializable, new TestEvent("last")]);

      expect(
        ndjson
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line).value),
      ).toEqual(["first", "last"]);
      expect(errorSpy).toHaveBeenCalledWith("Dropping an event that can't be serialized (hook-java com.example.Foo.bar): Error: expected a pointer");
      errorSpy.mockRestore();
    });

    it("returns an empty string if no event is left", () => {
      const errorSpy = spyOn(console, "error").mockImplementation(() => {});
      const circular: Record<string, unknown> = {};
      circular.self = circular;

      expect(serializeEvents([Object.assign(new TestEvent("bad"), { circular })])).toBe("");
      errorSpy.mockRestore();
    });

    it("strips empty structural fields from hook events by default", () => {
      const event = new SampleHookEvent({ in: [], out: [] }, { type: "void", value: "void" }, { javaStackTrace: [], nativeStackTrace: [] });

      const serialized = JSON.parse(serializeEvents([event]).trim());

      expect(serialized).not.toHaveProperty("argsIn");
      expect(serialized).not.toHaveProperty("argsOut");
      expect(serialized).not.toHaveProperty("returnValue");
      expect(serialized).not.toHaveProperty("stackTrace");
      expect(serialized.javaClass).toBe("com.example.Foo");
      expect(serialized.method).toBe("bar");
    });

    it("strips only empty arrays inside stackTrace while keeping non-empty traces and skipped reasons", () => {
      const javaOnly = new SampleHookEvent({ in: [], out: [] }, undefined, {
        javaStackTrace: ["com.example.Foo.bar (Foo.java:10)"],
        nativeStackTrace: [],
      });
      const skippedOnly = new SampleHookEvent({ in: [], out: [] }, undefined, { javaStackTrace: [], nativeStackTrace: [], skipped: "signal-stack" });

      const [first, second] = serializeEvents([javaOnly, skippedOnly])
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));

      expect(first.stackTrace).toEqual({ javaStackTrace: ["com.example.Foo.bar (Foo.java:10)"] });
      expect(second.stackTrace).toEqual({ skipped: "signal-stack" });
    });

    it("preserves empty runtime values inside decoded args and returnValue", () => {
      const event = new SampleHookEvent(
        {
          in: [
            { type: "java.lang.String", value: "" },
            { type: "java.util.List", value: [] },
            { type: "java.util.Map", value: {} },
            { type: "java.lang.Object", value: null },
            { type: "int", value: 0 },
            { type: "boolean", value: false },
          ],
          out: [],
        },
        { type: "java.lang.String", value: "" },
        { javaStackTrace: [], nativeStackTrace: [] },
      );

      const serialized = JSON.parse(serializeEvents([event]).trim());

      expect(serialized.argsIn).toHaveLength(6);
      expect(serialized.returnValue).toEqual({ type: "java.lang.String", value: "" });
      expect(serialized).not.toHaveProperty("argsOut");
      expect(serialized).not.toHaveProperty("stackTrace");
    });

    it("keeps empty structural fields when keepEmptyFields is true", () => {
      const event = new SampleHookEvent({ in: [], out: [] }, { type: "void", value: "void" }, { javaStackTrace: [], nativeStackTrace: [] });

      const serialized = JSON.parse(serializeEvents([event], true).trim());

      expect(serialized.argsIn).toEqual([]);
      expect(serialized.argsOut).toEqual([]);
      expect(serialized.returnValue).toEqual({ type: "void", value: "void" });
      expect(serialized.stackTrace).toEqual({ javaStackTrace: [], nativeStackTrace: [] });
    });

    it("writes the errno of a return value only if the call failed, or with keepEmptyFields", () => {
      const errno = { number: 2, name: "ENOENT", message: "No such file or directory" };
      const succeeded = new SampleHookEvent({ in: [], out: [] }, { type: "int", value: 0, errno: null });
      const failed = new SampleHookEvent({ in: [], out: [] }, { type: "int", value: -1, errno });

      expect(JSON.parse(serializeEvents([succeeded])).returnValue).toEqual({ type: "int", value: 0 });
      expect(JSON.parse(serializeEvents([succeeded], true)).returnValue).toEqual({ type: "int", value: 0, errno: null });
      expect(JSON.parse(serializeEvents([failed])).returnValue).toEqual({ type: "int", value: -1, errno });
    });
  });
});
