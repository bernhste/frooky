import { formatEventId, isoTimestamp, nextEventNumber } from "./eventId";

export abstract class BaseEvent {
  // `declare` keeps the compiler from also defining each field before the constructor sets it, half of an event's cost.
  declare private readonly eventNumber: number;
  declare private readonly time: number;
  abstract readonly type: string;

  constructor() {
    this.eventNumber = nextEventNumber();
    this.time = Date.now();
  }

  // Formatted when the event is sent, not on the thread of the hooked call.
  get id(): string {
    return formatEventId(this.eventNumber);
  }

  get timestamp(): string {
    return isoTimestamp(this.time);
  }
}
