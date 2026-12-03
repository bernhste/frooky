import { SEND_INTERVAL_MS } from "../defaultValues";
import { isJsThread, JS_THREAD_POLL_MS } from "../jsThread";
import { BaseEvent } from "./baseEvent";
import { EventSender, EventSenderOptions, serializeEvents } from "./eventSender";

class TestEvent extends BaseEvent {
  constructor(public readonly value: string) {
    super();
    this.type = "test-event";
  }
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// runs `fn` on a new thread and waits for it
function runOnNewThread(fn: () => void): void {
  const libc = Process.getModuleByName("libc.so");
  const cm = new CModule(
    `
    extern int pthread_create(void *, const void *, void *(*)(void *), void *);
    extern int pthread_join(unsigned long, void **);
    void run(void *(*fn)(void *)) {
      unsigned long thread;
      if (pthread_create(&thread, 0, fn, 0) == 0) pthread_join(thread, 0);
    }
    `,
    { pthread_create: libc.getExportByName("pthread_create"), pthread_join: libc.getExportByName("pthread_join") },
  );
  const onThread = new NativeCallback(
    () => {
      fn();
      return ptr(0);
    },
    "pointer",
    ["pointer"],
  );
  new NativeFunction(cm.run, "void", ["pointer"])(onThread);
}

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
      await wait(30);

      expect(sendSpy).toHaveBeenCalledWith([event]);
      expect(sender.size).toBe(0);
    });

    it("batches all events queued since the previous tick into a single send call", async () => {
      const sendSpy = fn();
      const eventA = new TestEvent("a");
      const eventB = new TestEvent("b");
      const sender = createSender({ sendIntervalMs: 30, sendFn: sendSpy });

      sender.start();
      sender.push(eventA, eventB);
      await wait(60);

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

      await wait(100);
      expect(sendSpy).toHaveBeenCalledWith([event]);
    });

    it("sends remaining events on interval even if batchSize was not reached", async () => {
      const sendSpy = fn();
      const event = new TestEvent("small-batch");
      const sender = createSender({ sendIntervalMs: 20, sendFn: sendSpy, batchSize: 10 });

      sender.start();
      sender.push(event);
      expect(sendSpy).not.toHaveBeenCalled();

      await wait(45);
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

      await wait(30);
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
        sender.push(eventA, eventB);
        calledOnAppThread = sendSpy.mock.calls.length > 0;
      });

      expect(calledOnAppThread).toBe(false);
      for (let i = 0; i < 50 && sendSpy.mock.calls.length === 0; i++) await wait(JS_THREAD_POLL_MS);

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
      sender.push(eventA, eventB, eventC);
      expect(sendSpy).not.toHaveBeenCalled();

      await wait(30);
      expect(sendSpy.mock.calls).toEqual([[[eventA, eventB]]]);
      expect(sender.size).toBe(1);
    });

    it("schedules a flush on start() if pre-existing events already reach batchSize", async () => {
      const sendSpy = fn();
      const eventA = new TestEvent("a");
      const eventB = new TestEvent("b");
      const sender = createSender({ sendIntervalMs: 5000, sendFn: sendSpy, batchSize: 2 });
      sender.push(eventA, eventB);

      sender.start();
      expect(sendSpy).not.toHaveBeenCalled();

      await wait(30);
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

      await wait(50);
      expect(sender.size).toBe(0);
      expect(sender.droppedCount).toBe(0);
      expect(received.length).toBe(total);
      expect(batchSizes.every((size) => size === 50)).toBe(true);
      expect(received[0]).toBe("event-0");
      expect(received[total - 1]).toBe(`event-${total - 1}`);
      for (let i = 0; i < total; i++) {
        if (received[i] !== `event-${i}`) throw new Error(`Out of order at ${i}: ${received[i]}`);
      }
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
      await wait(35);

      expect(sender.size).toBe(1);
      expect(errorSpy).toHaveBeenCalled();

      sender.push(new TestEvent("second"));
      shouldFail = false;
      await wait(40);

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
      sender.push(new TestEvent("1"), new TestEvent("2"));
      await wait(30);
      const callsAfterFirstFailure = sendSpy.mock.calls.length;
      expect(callsAfterFirstFailure).toBe(1);

      // while backed off, pushing past maxQueueSize does not schedule more immediate flushes and bounds the queue
      sender.push(new TestEvent("3"), new TestEvent("4"), new TestEvent("5"), new TestEvent("6"));
      await wait(30);

      expect(sendSpy.mock.calls.length).toBe(callsAfterFirstFailure);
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

      sender.push(eventA, eventB, eventC);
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
      sender.push(new TestEvent("a"), new TestEvent("b"));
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
      await wait(30);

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
      await wait(35);

      expect(sendSpyA).toHaveBeenCalledWith([eventA]);
      expect(sendSpyB).toHaveBeenCalledWith([eventB]);
    });
  });

  describe("serializeEvents()", () => {
    it("writes one JSON line per event", () => {
      const lines = serializeEvents([new TestEvent("a"), new TestEvent("b")]).split("\n");

      expect(lines.length).toBe(3);
      expect(JSON.parse(lines[0]).value).toBe("a");
      expect(JSON.parse(lines[1]).value).toBe("b");
      expect(lines[2]).toBe("");
    });

    it("drops an event that can't be serialized and keeps the others", () => {
      const errorSpy = spyOn(console, "error").mockImplementation(() => {});
      // like the wrapper of a Java object, whose serialization calls into the Java VM and fails
      const unserializable = Object.assign(new TestEvent("bad"), {
        javaClass: "com.example.Foo",
        method: "bar",
        returnValue: {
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
      expect(errorSpy).toHaveBeenCalledWith("Dropping an event that can't be serialized (test-event com.example.Foo.bar): Error: expected a pointer");
      errorSpy.mockRestore();
    });

    it("returns an empty string if no event is left", () => {
      const errorSpy = spyOn(console, "error").mockImplementation(() => {});
      const circular: Record<string, unknown> = {};
      circular.self = circular;

      expect(serializeEvents([Object.assign(new TestEvent("bad"), { circular })])).toBe("");
      errorSpy.mockRestore();
    });
  });
});
