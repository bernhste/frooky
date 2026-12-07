import { MAX_EVENT_QUEUE_SIZE, SEND_BATCH_SIZE, SEND_INTERVAL_MS } from "../defaultValues";
import { runOnJsThread } from "../jsThread";
import { plural } from "../utils";
import { BaseEvent } from "./baseEvent";
import { HookEvent } from "./hookEvent";

const COMPACT_THRESHOLD = 1024;

export type EventSenderOptions = {
  sendIntervalMs?: number;
  sendFn?: (events: BaseEvent[]) => void;
  batchSize?: number;
  maxQueueSize?: number;
  keepEmptyFields?: boolean;
};

// One NDJSON line per event. An event that can't be serialized, e.g. with the wrapper of a Java object as a value, is
// dropped with an error, so it doesn't cost the other events.
export function serializeEvents(events: BaseEvent[], keepEmptyFields = false): string {
  let ndjson = "";
  for (const event of events) {
    try {
      const value = event instanceof HookEvent ? event.toRecord(keepEmptyFields) : event;
      ndjson += JSON.stringify(value) + "\n";
    } catch (error) {
      console.error(`Dropping an event that can't be serialized (${describeEvent(event)}): ${error}`);
    }
  }
  return ndjson;
}

// e.g. `hook-java org.owasp.mastestapp.MastgTest.receiveList`
function describeEvent(event: BaseEvent): string {
  const { javaClass, method, module, symbol, offset } = event as unknown as Record<string, unknown>;
  const target = javaClass !== undefined ? `${javaClass}.${method}` : module !== undefined ? `${module}!${symbol ?? offset}` : undefined;
  return target ? `${event.type} ${target}` : String(event.type);
}

function defaultSendEvents(events: BaseEvent[], keepEmptyFields = false): void {
  const ndjson = serializeEvents(events, keepEmptyFields);
  if (ndjson) send(ndjson);
}

// Buffers events from any thread and sends them in NDJSON batches on Frida's JS thread.
// Pushing is O(1) and never serializes or calls send() on the caller's stack, keeping app threads off IPC.
export class EventSender {
  private queue: (BaseEvent | undefined)[] = [];
  private head = 0;
  private totalDropped = 0;
  private unreportedDropped = 0;
  private intervalId: ReturnType<typeof setInterval> | null = null;
  private flushScheduled = false;
  private flushing = false;
  // after a sendFn error, wait for the periodic timer instead of re-scheduling on every push
  private backoffToInterval = false;
  private generation = 0;

  private readonly sendIntervalMs: number;
  private readonly sendFn: (events: BaseEvent[]) => void;
  private readonly batchSize: number;
  private readonly maxQueueSize: number;

  constructor({
    sendIntervalMs = SEND_INTERVAL_MS,
    sendFn,
    batchSize = SEND_BATCH_SIZE,
    maxQueueSize = MAX_EVENT_QUEUE_SIZE,
    keepEmptyFields = false,
  }: EventSenderOptions = {}) {
    this.sendIntervalMs = sendIntervalMs;
    this.sendFn = sendFn ?? ((events) => defaultSendEvents(events, keepEmptyFields));
    this.maxQueueSize = Math.max(1, maxQueueSize);
    this.batchSize = Math.min(Math.max(1, batchSize), this.maxQueueSize);
  }

  public get size(): number {
    return this.queue.length - this.head;
  }

  public get droppedCount(): number {
    return this.totalDropped;
  }

  public push(...events: BaseEvent[]): void {
    if (events.length === 0) return;
    const available = this.maxQueueSize - this.size;
    if (available <= 0) {
      this.totalDropped += events.length;
      this.unreportedDropped += events.length;
    } else if (events.length <= available) {
      for (let i = 0; i < events.length; i++) {
        this.queue.push(events[i]);
      }
    } else {
      for (let i = 0; i < available; i++) {
        this.queue.push(events[i]);
      }
      const dropped = events.length - available;
      this.totalDropped += dropped;
      this.unreportedDropped += dropped;
    }
    if (this.size >= this.batchSize && !this.backoffToInterval) {
      this.scheduleFlush();
    }
  }

  public start(): void {
    if (this.intervalId !== null) return;
    this.intervalId = setInterval(() => {
      this.flush(1);
    }, this.sendIntervalMs);
    if (this.size >= this.batchSize) {
      this.scheduleFlush();
    }
  }

  // Synchronously drains all buffered events in batches. Call on Frida's JS thread (e.g. during prepareDetach()).
  public flushNow(): void {
    this.backoffToInterval = false;
    this.flush(1);
  }

  // Stops periodic flushing and cancels any scheduled batch flush. Buffered events stay queued until flushNow() or start().
  public stop(): void {
    if (this.intervalId !== null) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    this.flushScheduled = false;
    this.generation++;
  }

  private scheduleFlush(): void {
    if (this.flushScheduled || this.intervalId === null) return;
    this.flushScheduled = true;
    const gen = this.generation;
    runOnJsThread(() => {
      if (gen !== this.generation || this.intervalId === null) return;
      this.flushScheduled = false;
      this.flush(this.batchSize);
    });
  }

  private flush(minCount: number): void {
    if (this.flushing) return;
    this.flushing = true;
    try {
      this.reportDroppedEvents();
      while (this.size >= minCount && this.size > 0) {
        const count = Math.min(this.batchSize, this.size);
        const batch = this.queue.slice(this.head, this.head + count) as BaseEvent[];
        try {
          this.sendFn(batch);
        } catch (error) {
          console.error(`Failed to send events: ${error}`);
          this.backoffToInterval = true;
          break;
        }
        this.backoffToInterval = false;
        this.consume(count);
      }
    } finally {
      this.flushing = false;
    }
  }

  private consume(count: number): void {
    const end = this.head + count;
    for (let i = this.head; i < end; i++) {
      this.queue[i] = undefined;
    }
    this.head = end;
    if (this.head === this.queue.length) {
      this.queue.length = 0;
      this.head = 0;
    } else if (this.head >= Math.min(COMPACT_THRESHOLD, this.maxQueueSize) && this.head * 2 >= this.queue.length) {
      this.queue = this.queue.slice(this.head);
      this.head = 0;
    }
  }

  private reportDroppedEvents(): void {
    if (this.unreportedDropped === 0) return;
    const dropped = this.unreportedDropped;
    this.unreportedDropped = 0;
    console.error(`Dropped ${plural(dropped, "event")} because the event queue reached its limit of ${this.maxQueueSize}`);
  }
}
