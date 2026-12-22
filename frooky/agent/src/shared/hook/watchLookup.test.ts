import type { LaterHooks, Resolution, Waiting } from "./hookManager";
import { isWaiting } from "./hookManager";
import type { LookupHandlers } from "./watchLookup";
import { cancelWhenAllRemoved, watchLookup } from "./watchLookup";

function fakeLaterHooks() {
  const removed = new Set<number>();
  const cancellations = new Map<number, (() => void)[]>();
  const recorded: { index: number; hooks: string[]; hookedCount?: number }[] = [];
  const laterHooks: LaterHooks<string[]> & {
    recorded: typeof recorded;
    remove: (...indices: number[]) => void;
  } = {
    recorded,
    wanted: (index) => !removed.has(index),
    installed: (index, hooks, hookedCount) => {
      recorded.push({ index, hooks, hookedCount });
    },
    onRemoved: (index, cancel) => {
      if (removed.has(index)) cancel();
      else cancellations.set(index, [...(cancellations.get(index) ?? []), cancel]);
    },
    remove: (...indices) => {
      for (const index of indices) {
        removed.add(index);
        for (const cancel of cancellations.get(index) ?? []) cancel();
        cancellations.delete(index);
      }
    },
  };
  return laterHooks;
}

async function waitingOf<T>(resolution: Resolution<T>): Promise<Waiting<T>> {
  const result = await resolution;
  if (!isWaiting(result)) throw new Error("expected Waiting resolution");
  return result;
}

describe("cancelWhenAllRemoved()", () => {
  it("invokes cancel once, only after every declaration index is removed", () => {
    const later = fakeLaterHooks();
    let cancelled = 0;

    cancelWhenAllRemoved([0, 1], later, () => cancelled++);
    expect(cancelled).toBe(0);

    later.remove(0);
    expect(cancelled).toBe(0);

    later.remove(1);
    later.remove(1);
    expect(cancelled).toBe(1);
  });

  it("invokes cancel right away when every declaration is already removed", () => {
    const later = fakeLaterHooks();
    later.remove(0);
    let cancelled = 0;

    cancelWhenAllRemoved([0], later, () => cancelled++);

    expect(cancelled).toBe(1);
  });
});

describe("watchLookup()", () => {
  it("returns uninstalled hooks synchronously when findNow succeeds and keepMatching is false", () => {
    const installed: string[][] = [];
    let subscribed = false;

    const resolutions = watchLookup<string, string>({
      indices: [0, 1],
      keepMatching: false,
      findNow: () => "Loaded",
      hooksFor: (index, found) => [`${index}:${found}`],
      install: (hooks) => {
        installed.push(hooks);
        return hooks.length;
      },
      subscribe: () => {
        subscribed = true;
        return () => {};
      },
    });

    expect(resolutions).toEqual([["0:Loaded"], ["1:Loaded"]]);
    expect(installed).toEqual([]);
    expect(subscribed).toBe(false);
  });

  it("settles directly when onFound fires before markWaiting, and installs when installFirstLate is true", async () => {
    const installed: string[][] = [];
    let handlers!: LookupHandlers<string>;

    const resolutions = watchLookup<string, string>({
      indices: [0, 1],
      keepMatching: false,
      findNow: () => null,
      hooksFor: (index, found) => (index === 0 ? [`${index}:${found}`] : null),
      install: (hooks) => {
        installed.push(hooks);
        return hooks.length;
      },
      installFirstLate: true,
      subscribe: (registered) => {
        handlers = registered;
        return () => {};
      },
    });

    handlers.onFound("AtTargetReady");
    handlers.markWaiting();

    // A resolution is a value or a promise.
    // oxlint-disable-next-line typescript/await-thenable
    expect(await Promise.all(resolutions)).toEqual([["0:AtTargetReady"], null]);
    expect(installed).toEqual([["0:AtTargetReady"]]);
  });

  it("transitions to Waiting on markWaiting, settles on the first late match, and passes later pattern matches to LaterHooks.installed", async () => {
    const later = fakeLaterHooks();
    const installed: string[][] = [];
    let handlers!: LookupHandlers<string>;
    let stopped = 0;

    const resolutions = watchLookup<string, string>({
      indices: [0, 1],
      keepMatching: true,
      findNow: () => null,
      hooksFor: (index, found) => [`${index}:${found}`],
      install: (hooks) => {
        installed.push(hooks);
        return hooks.length;
      },
      installFirstLate: true,
      laterHooks: later,
      subscribe: (registered) => {
        handlers = registered;
        handlers.markWaiting();
        return () => {
          stopped++;
        };
      },
    });

    const [firstWaiting, secondWaiting] = await Promise.all(resolutions.map(waitingOf));
    handlers.onFound("FirstMatch");

    expect(await firstWaiting.waiting).toEqual(["0:FirstMatch"]);
    expect(await secondWaiting.waiting).toEqual(["1:FirstMatch"]);
    expect(installed).toEqual([["0:FirstMatch"], ["1:FirstMatch"]]);
    expect(later.recorded).toEqual([]);
    expect(stopped).toBe(0);

    handlers.onFound("SecondMatch");
    expect(installed).toEqual([["0:FirstMatch"], ["1:FirstMatch"], ["0:SecondMatch"], ["1:SecondMatch"]]);
    expect(later.recorded).toEqual([
      { index: 0, hooks: ["0:SecondMatch"], hookedCount: 1 },
      { index: 1, hooks: ["1:SecondMatch"], hookedCount: 1 },
    ]);

    later.remove(0, 1);
    expect(stopped).toBe(1);
  });

  it("stops the subscription and settles pending Resolution as Waiting when all declarations are removed while waiting", async () => {
    const later = fakeLaterHooks();
    let stopped = 0;

    const [resolution] = watchLookup<string, string>({
      indices: [0],
      keepMatching: false,
      findNow: () => null,
      hooksFor: (index, found) => [`${index}:${found}`],
      install: (hooks) => hooks.length,
      laterHooks: later,
      subscribe: () => () => {
        stopped++;
      },
    });

    later.remove(0);

    expect(stopped).toBe(1);
    expect(isWaiting(await resolution)).toBe(true);
  });

  it("unsubscribes right away when all declarations are already removed before watchLookup subscribes", () => {
    const later = fakeLaterHooks();
    later.remove(0);
    let stopped = 0;

    void watchLookup<string, string>({
      indices: [0],
      keepMatching: true,
      findNow: () => "Loaded",
      hooksFor: (index, found) => [`${index}:${found}`],
      install: (hooks) => hooks.length,
      laterHooks: later,
      subscribe: () => () => {
        stopped++;
      },
    });

    expect(stopped).toBe(1);
  });

  it("rejects only the failing declaration when hooksFor throws on a late match", async () => {
    let handlers!: LookupHandlers<string>;

    const resolutions = watchLookup<string, string>({
      indices: [0, 1],
      keepMatching: false,
      findNow: () => null,
      hooksFor: (index, found) => {
        if (index === 0) throw new Error("bad signature");
        return [`${index}:${found}`];
      },
      install: (hooks) => hooks.length,
      subscribe: (registered) => {
        handlers = registered;
        handlers.markWaiting();
        return () => {};
      },
    });

    const [failing, succeeding] = await Promise.all(resolutions.map(waitingOf));
    handlers.onFound("Late");

    await expect(failing.waiting).rejects.toThrow("bad signature");
    expect(await succeeding.waiting).toEqual(["1:Late"]);
  });
});
