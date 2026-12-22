import type { HookEvent } from "./hookEvent";

// The hooks of one function record a call one after the other, on the thread of the call. While a group is open on a
// thread, the agent collects the events of that thread, and writes those that say the same once, with all their hook files.
const openGroups = new Map<number, HookEvent[]>();

type CallGroupHandler = (events: HookEvent[]) => void;

let closed: CallGroupHandler = () => {};

// Returns the handler it replaces.
export function onCallGroupClosed(handle: CallGroupHandler): CallGroupHandler {
  const previous = closed;
  closed = handle;
  return previous;
}

// False if the thread has one already: hook code of the group called a hooked function, whose hooks don't run.
export function openCallGroup(tid: number): boolean {
  if (openGroups.has(tid)) return false;
  openGroups.set(tid, []);
  return true;
}

export function closeCallGroup(tid: number): void {
  const events = openGroups.get(tid);
  openGroups.delete(tid);
  if (events && events.length > 0) closed(events);
}

// The thread ID is only read while a group is open, as most functions have one hook.
export function openCallGroupOfThread(): HookEvent[] | undefined {
  return openGroups.size === 0 ? undefined : openGroups.get(Process.getCurrentThreadId());
}

export function mergeSameRecords(events: HookEvent[], keepEmptyFields: boolean, fridaTypes: boolean): HookEvent[] {
  if (events.length < 2) return events;
  const byContent = new Map<string, HookEvent>();
  const merged: HookEvent[] = [];
  for (const event of events) {
    let content: string;
    try {
      content = event.mergeKey(keepEmptyFields, fridaTypes);
    } catch {
      // Sending it reports the value that can't be serialized.
      merged.push(event);
      continue;
    }
    const same = byContent.get(content);
    if (same) {
      same.addHookFilesOf(event);
    } else {
      byContent.set(content, event);
      merged.push(event);
    }
  }
  return merged;
}
