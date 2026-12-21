import { setTimeoutOnJsThread } from "../jsThread";
import { sleepMilliseconds } from "../utils";

export const DETACH_RELEASE_TIMEOUT_MS = 3000;

const RETIRED_IDLE_MS = 1000;

export type CallCounts = { inFlight: number; finished: number };

type Retired<T> = { calls: CallCounts; finished: number; resource: T };

// Keeps what unhooked code still uses until no call is in flight and none finished for idleMs, because a thread can be
// inside a replacement before it counts the call and after it counted it as finished.
export class RetiredCalls<T> {
  private retired: Retired<T>[] = [];
  private releaseScheduled = false;

  constructor(
    private readonly idleMs = RETIRED_IDLE_MS,
    private readonly isReleasable: (resource: T) => boolean = () => true,
    private readonly release: (resource: T) => void = () => {},
  ) {}

  get size(): number {
    return this.retired.length;
  }

  add(calls: CallCounts, resource: T): void {
    this.retired.push({ calls, finished: calls.finished, resource });
    this.scheduleRelease();
  }

  async whenReleased(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (this.retired.length > 0) {
      if (Date.now() >= deadline) return false;
      await sleepMilliseconds(Math.min(50, this.idleMs));
    }
    return true;
  }

  private scheduleRelease(): void {
    if (this.releaseScheduled) return;
    this.releaseScheduled = true;
    setTimeoutOnJsThread(() => {
      this.releaseScheduled = false;
      this.retired = this.retired.filter((retired) => {
        const { inFlight, finished } = retired.calls;
        const idle = inFlight === 0 && finished === retired.finished && this.isReleasable(retired.resource);
        retired.finished = finished;
        if (idle) this.release(retired.resource);
        return !idle;
      });
      if (this.retired.length > 0) this.scheduleRelease();
    }, this.idleMs);
  }
}
