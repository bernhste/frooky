import { FunctionCallbacks, FunctionHook, FunctionListeners } from "./functionListeners";

// Module level: its code must outlive the hooks on it
const cm = new CModule(`
  int add_one (int value) {
    return value + 1;
  }
`);
const addOne = new NativeFunction(cm.add_one, "int", ["int"]);

type Hook = FunctionHook<InvocationArguments, InvocationReturnValue, number>;
type Seen = { enters: number[]; leaves: string[] };

// A hook that records the argument on enter and passes it to its leave, which records it with the return value
function recordingHook(seen: Seen, withLeave = true): Hook {
  return {
    enter(_context, args) {
      const value = args[0].toInt32();
      seen.enters.push(value);
      return value;
    },
    ...(withLeave && {
      leave(_context: InvocationContext, returnValue: InvocationReturnValue, call: number) {
        seen.leaves.push(`${call} -> ${returnValue.toInt32()}`);
      },
    }),
  };
}

function newSeen(): Seen {
  return { enters: [], leaves: [] };
}

// FunctionListeners that attach with Frida's Interceptor and count their attaches
function interceptorListeners(): { listeners: FunctionListeners<InvocationArguments, InvocationReturnValue, Hook>; attaches: () => number } {
  let attaches = 0;
  const listeners = new FunctionListeners<InvocationArguments, InvocationReturnValue, Hook>(
    (address, callbacks: FunctionCallbacks<InvocationArguments, InvocationReturnValue>) => {
      const listener = Interceptor.attach(address, callbacks);
      // the NativeFunction calls right after it
      Interceptor.flush();
      attaches++;
      return listener;
    },
  );
  return { listeners, attaches: () => attaches };
}

function removeAll(listeners: FunctionListeners<InvocationArguments, InvocationReturnValue, Hook>, hooks: Hook[]): void {
  for (const hook of hooks) listeners.remove(cm.add_one, hook);
  Interceptor.flush();
}

describe("FunctionListeners", () => {
  it("runs the enter and leave of each of three hooks with both on one function", () => {
    const { listeners, attaches } = interceptorListeners();
    const seen = [newSeen(), newSeen(), newSeen()];
    const hooks = seen.map((s) => recordingHook(s));
    try {
      for (const hook of hooks) listeners.add(cm.add_one, hook);

      expect(addOne(41)).toBe(42);
      expect(seen).toEqual(Array(3).fill({ enters: [41], leaves: ["41 -> 42"] }));
      expect(attaches()).toBe(1);
      expect(listeners.hooksAt(cm.add_one)).toEqual(hooks);
    } finally {
      removeAll(listeners, hooks);
    }
  });

  it("detaches its listener with the last hook of the function", () => {
    const { listeners } = interceptorListeners();
    const seen = newSeen();
    const hook = recordingHook(seen);
    listeners.add(cm.add_one, hook);
    removeAll(listeners, [hook]);

    expect(addOne(1)).toBe(2);
    expect(seen).toEqual(newSeen());
    expect(listeners.hooksAt(cm.add_one)).toEqual([]);
  });

  it("attaches a listener with onLeave when the first hook with a leave joins hooks without one", () => {
    const { listeners, attaches } = interceptorListeners();
    const enterOnly = newSeen();
    const withLeave = newSeen();
    const hooks = [recordingHook(enterOnly, false), recordingHook(withLeave)];
    try {
      for (const hook of hooks) listeners.add(cm.add_one, hook);

      expect(addOne(7)).toBe(8);
      expect([enterOnly, withLeave]).toEqual([
        { enters: [7], leaves: [] },
        { enters: [7], leaves: ["7 -> 8"] },
      ]);
      expect(attaches()).toBe(2);
    } finally {
      removeAll(listeners, hooks);
    }
  });

  it("skips the leave of a hook removed during the call", () => {
    const { listeners } = interceptorListeners();
    const kept = newSeen();
    const removed = newSeen();
    const keptHook = recordingHook(kept);
    const removedHook = recordingHook(removed);
    const removingEnter = removedHook.enter;
    removedHook.enter = (context, args) => {
      listeners.remove(cm.add_one, removedHook);
      return removingEnter.call(removedHook, context, args);
    };
    try {
      listeners.add(cm.add_one, keptHook);
      listeners.add(cm.add_one, removedHook);

      expect(addOne(2)).toBe(3);
      expect([kept, removed]).toEqual([
        { enters: [2], leaves: ["2 -> 3"] },
        { enters: [2], leaves: [] },
      ]);
    } finally {
      removeAll(listeners, [keptHook, removedHook]);
    }
  });

  it("keeps nothing of a hook whose attach throws", () => {
    const listeners = new FunctionListeners<InvocationArguments, InvocationReturnValue, Hook>(() => {
      throw new Error("Can't attach");
    });

    expect(() => listeners.add(cm.add_one, recordingHook(newSeen()))).toThrow("Can't attach");
    expect(listeners.hooksAt(cm.add_one)).toEqual([]);
  });
});
