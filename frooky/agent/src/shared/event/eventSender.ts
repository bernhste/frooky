import {
  BREAK_INTERVAL_MS,
  BUSY_EVENTS_PER_MS,
  FLUSH_BUDGET_MS,
  MAX_EVENT_QUEUE_SIZE,
  PAUSE_MS,
  SEND_BATCH_SIZE,
  SEND_INTERVAL_MS,
} from "../defaultValues";
import { isJsThread, runOnJsThread } from "../jsThread";
import { plural } from "../utils";
import type { BaseEvent } from "./baseEvent";
import { HookEvent } from "./hookEvent";

const COMPACT_THRESHOLD = 1024;

export type EventSenderOptions = {
  sendIntervalMs?: number;
  sendFn?: (events: BaseEvent[]) => void;
  batchSize?: number;
  maxQueueSize?: number;
  flushBudgetMs?: number;
  pauseFn?: () => void;
  keepEmptyFields?: boolean;
  fridaTypes?: boolean;
};

// Drops individual unserializable events so one bad value does not lose the whole batch.
export function serializeEvents(events: BaseEvent[], keepEmptyFields = false, fridaTypes = false): string {
  let ndjson = "";
  for (const event of events) {
    try {
      ndjson += (event instanceof HookEvent ? event.toJsonText(keepEmptyFields, fridaTypes) : JSON.stringify(event)) + "\n";
    } catch (error) {
      console.error(`Dropping an event that can't be serialized (${describeEvent(event)}): ${error}`);
    }
  }
  return ndjson;
}

function describeEvent(event: BaseEvent): string {
  const target = event instanceof HookEvent ? event.describeTarget() : undefined;
  return target ? `${event.type} ${target}` : String(event.type);
}

function defaultSendEvents(events: BaseEvent[], keepEmptyFields = false, fridaTypes = false): void {
  const ndjson = serializeEvents(events, keepEmptyFields, fridaTypes);
  if (ndjson) send(ndjson);
}

// Buffers events from any thread in O(1) and flushes NDJSON batches on Frida's JS thread to keep app threads off IPC.
export class EventSender {
  private queue: (BaseEvent | undefined)[] = [];
  private head = 0;
  private totalDropped = 0;
  private unreportedDropped = 0;
  private intervalId: ReturnType<typeof setInterval> | null = null;
  private flushScheduled = false;
  private flushing = false;
  // After a sendFn error, wait for the periodic timer instead of rescheduling on every push.
  private backoffToInterval = false;
  private generation = 0;
  private pushedSinceBreak = 0;
  private lastBreak = 0;
  private breakUntil = 0;

  private readonly sendIntervalMs: number;
  private readonly sendFn: (events: BaseEvent[]) => void;
  private readonly batchSize: number;
  private readonly maxQueueSize: number;
  private readonly flushBudgetMs: number;
  private readonly pauseFn: () => void;

  constructor({
    sendIntervalMs = SEND_INTERVAL_MS,
    sendFn,
    batchSize = SEND_BATCH_SIZE,
    maxQueueSize = MAX_EVENT_QUEUE_SIZE,
    flushBudgetMs = FLUSH_BUDGET_MS,
    pauseFn = () => Thread.sleep(PAUSE_MS / 1000),
    keepEmptyFields = false,
    fridaTypes = false,
  }: EventSenderOptions = {}) {
    this.sendIntervalMs = sendIntervalMs;
    this.sendFn = sendFn ?? ((events) => defaultSendEvents(events, keepEmptyFields, fridaTypes));
    this.maxQueueSize = Math.max(1, maxQueueSize);
    this.flushBudgetMs = flushBudgetMs;
    this.pauseFn = pauseFn;
    this.batchSize = Math.min(Math.max(1, batchSize), this.maxQueueSize);
  }

  public get size(): number {
    return this.queue.length - this.head;
  }

  public get droppedCount(): number {
    return this.totalDropped;
  }

  // `always` is for the records about hooks, which are few and which the calls that follow refer to.
  public push(event: BaseEvent, always = false): void {
    const queued = this.queue.length - this.head;
    if (queued >= this.maxQueueSize && !always) {
      this.totalDropped++;
      this.unreportedDropped++;
    } else {
      this.queue.push(event);
    }
    if (queued + 1 >= this.batchSize && !this.backoffToInterval) this.scheduleFlush();

    // A pause releases the JavaScript lock. Busy app threads otherwise take it again before a waiting thread is awake:
    // the JS thread, so that events are dropped, or one that rarely calls a hook, e.g. the UI thread.
    const pauses = this.isBreak() || (queued * 2 >= this.maxQueueSize && !this.backoffToInterval);
    if (pauses && this.intervalId !== null && !isJsThread()) this.pauseFn();
  }

  // All busy threads have to pause at the same time, or the others keep the lock among themselves.
  private isBreak(): boolean {
    if (++this.pushedSinceBreak % this.batchSize === 0) {
      const now = Date.now();
      const elapsed = now - this.lastBreak;
      if (elapsed >= BREAK_INTERVAL_MS) {
        if (this.pushedSinceBreak >= elapsed * BUSY_EVENTS_PER_MS) this.breakUntil = now + PAUSE_MS;
        this.lastBreak = now;
        this.pushedSinceBreak = 0;
      }
    }
    if (this.breakUntil === 0) return false;
    if (Date.now() < this.breakUntil) return true;
    this.breakUntil = 0;
    return false;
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

  // Call on Frida's JS thread (e.g. during prepareDetach).
  public flushNow(): void {
    this.backoffToInterval = false;
    this.flush(1, Infinity);
  }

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

  private flush(minCount: number, budgetMs = this.flushBudgetMs): void {
    if (this.flushing) return;
    this.flushing = true;
    const start = Date.now();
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
        // App threads that call a hook wait for the JavaScript lock while this thread sends.
        if (Date.now() - start >= budgetMs && this.size >= this.batchSize) {
          this.scheduleFlush();
          break;
        }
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
