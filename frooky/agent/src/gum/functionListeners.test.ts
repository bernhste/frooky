import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../shared/defaultValues";
import type { Hook as FrookyHook } from "../shared/hook/hook";
import { countFilteredCall, filteredCallCount } from "../shared/hook/hook";
import { logger } from "../shared/logger";
import { canCompileCModule, describeWithCModule, ERRNO_LOCATION, LIBC, untilHooked } from "../shared/testSupport";
import type { FunctionCallbacks, FunctionHook, NativeFiltering } from "./functionListeners";
import { FunctionListeners } from "./functionListeners";
import { NativeCallerFilter } from "./nativeCallerFilter";

// Module level: its code must outlive the hooks on it
const cm = canCompileCModule
  ? new CModule(`
  int add_one (int value) {
    return value + 1;
  }
`)
  : null!;
const addOne = canCompileCModule ? new NativeFunction(cm.add_one, "int", ["int"]) : null!;

// qsort() calls compare_ints() from the C library, a NativeFunction call comes from Frida's agent. Returns 1 for
// different values in either order, as the order in which qsort() passes them differs between C libraries.
const compareCm = canCompileCModule
  ? new CModule(
      `
  extern int *__errno (void);
  int compare_ints (const int *a, const int *b) {
    *__errno () = 2;
    return *a != *b;
  }
`,
      { __errno: ERRNO_LOCATION },
    )
  : null!;
const compareInts = canCompileCModule ? new NativeFunction(compareCm.compare_ints, "int", ["pointer", "pointer"]) : null!;
const qsort = new NativeFunction(Process.getModuleByName(LIBC).getExportByName("qsort"), "void", ["pointer", "size_t", "size_t", "pointer"]);

function sortTwo(): void {
  const values = Memory.alloc(8);
  values.writeS32(2);
  values.add(4).writeS32(1);
  qsort(values, 2, 4, compareCm.compare_ints);
}

function compareDirectly(): void {
  const values = Memory.alloc(8);
  compareInts(values, values.add(4));
}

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
function interceptorListeners(keepLastListener = false): {
  listeners: FunctionListeners<InvocationArguments, InvocationReturnValue, Hook>;
  attaches: () => number;
  detachAll: () => void;
} {
  const attached: InvocationListener[] = [];
  const listeners = new FunctionListeners<InvocationArguments, InvocationReturnValue, Hook>(
    (address, callbacks: FunctionCallbacks<InvocationArguments, InvocationReturnValue>) => {
      const listener = Interceptor.attach(address, callbacks);
      // the NativeFunction calls right after it
      Interceptor.flush();
      attached.push(listener);
      return listener;
    },
    undefined,
    undefined,
    keepLastListener,
  );
  const detachAll = () => {
    for (const listener of attached) listener.detach();
    Interceptor.flush();
  };
  return { listeners, attaches: () => attached.length, detachAll };
}

function removeAll(listeners: FunctionListeners<InvocationArguments, InvocationReturnValue, Hook>, hooks: Hook[]): void {
  for (const hook of hooks) listeners.remove(cm.add_one, hook);
  Interceptor.flush();
}

// A hook whose callerFilter matches the C library, as frooky's Objective-C and Swift hooks: `enter` checks it itself
type FilteredHook = FunctionHook<InvocationArguments, InvocationReturnValue, string> & {
  name: string;
  stats: FrookyHook;
  callerFilter: NativeCallerFilter;
  // what the hook saw: `<caller module>` on enter, `<return value>` on leave
  seen: string[];
  // the registers of each call, `x0` on enter and on leave, if the hook reads them
  registers?: string[];
  needsInvocationContext?: boolean;
};

const FILTERING: NativeFiltering<FilteredHook> = {
  jsListenerReason: (hook) => (hook.needsInvocationContext ? "a hook needs Frida's invocation context" : undefined),
  argCount: () => 2,
  readsRegisters: (hook) => hook.registers !== undefined,
  statsHook: (hook) => hook.stats,
  describe: (hook) => hook.name,
};

function filteredHook(name: string, options: { needsInvocationContext?: boolean; readsRegisters?: boolean } = {}): FilteredHook {
  const hook: FilteredHook = {
    name,
    stats: { hookSettings: DEFAULT_HOOK_SETTINGS, decoderSettings: DEFAULT_BASE_DECODER_SETTINGS },
    callerFilter: new NativeCallerFilter({ equals: LIBC }, name),
    seen: [],
    ...(options.readsRegisters && { registers: [] }),
    needsInvocationContext: options.needsInvocationContext,
    enter(context, args) {
      if (!hook.callerFilter.matches(context.returnAddress)) {
        countFilteredCall(hook.stats);
        return undefined;
      }
      hook.seen.push(Process.findModuleByAddress(context.returnAddress)?.name ?? "?");
      const x0 = (context.context as Arm64CpuContext).x0;
      hook.registers?.push(`enter x0 ${x0.equals(args[0]) ? "= args[0]" : `${x0} != ${args[0]}`}`);
      return name;
    },
    leave(context, returnValue) {
      hook.seen.push(String(returnValue.toInt32()));
      hook.registers?.push(`leave x0 ${(context.context as Arm64CpuContext).x0.toInt32()}`);
    },
  };
  return hook;
}

function nativeFilteringListeners(): FunctionListeners<InvocationArguments, InvocationReturnValue, FilteredHook> {
  return new FunctionListeners<InvocationArguments, InvocationReturnValue, FilteredHook>(
    (address, callbacks) => Interceptor.attach(address, callbacks),
    FILTERING,
  );
}

function removeFiltered(listeners: FunctionListeners<InvocationArguments, InvocationReturnValue, FilteredHook>, hooks: FilteredHook[]): void {
  for (const hook of hooks) {
    listeners.remove(compareCm.compare_ints, hook);
    hook.callerFilter.dispose();
  }
  Interceptor.flush();
}

describeWithCModule("FunctionListeners", () => {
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
    listeners.remove(cm.add_one, hook);

    expect(addOne(1)).toBe(2);
    expect(seen).toEqual(newSeen());
    expect(listeners.hooksAt(cm.add_one)).toEqual([]);
  });

  it("uses the kept listener of a function without hooks for its next hook", () => {
    const { listeners, attaches, detachAll } = interceptorListeners(true);
    const [first, second] = [newSeen(), newSeen()];
    const [firstHook, secondHook] = [recordingHook(first), recordingHook(second)];
    try {
      listeners.add(cm.add_one, firstHook);
      expect(addOne(1)).toBe(2);
      listeners.remove(cm.add_one, firstHook);
      expect(addOne(2)).toBe(3);
      expect(listeners.hooksAt(cm.add_one)).toEqual([]);
      listeners.add(cm.add_one, secondHook);
      expect(addOne(3)).toBe(4);
      listeners.remove(cm.add_one, secondHook);

      expect(attaches()).toBe(1);
      expect(first).toEqual({ enters: [1], leaves: ["1 -> 2"] });
      expect(second).toEqual({ enters: [3], leaves: ["3 -> 4"] });
    } finally {
      detachAll();
    }
  });

  it("keeps the per-call data of a function that several FunctionListeners hooked one after the other", () => {
    const all = [0, 1, 2, 3].map(() => interceptorListeners(true));
    try {
      for (const { listeners } of all) {
        const seen = newSeen();
        const hook = recordingHook(seen);
        listeners.add(cm.add_one, hook);
        expect(addOne(1)).toBe(2);
        listeners.remove(cm.add_one, hook);
        expect(seen).toEqual({ enters: [1], leaves: ["1 -> 2"] });
      }
    } finally {
      for (const { detachAll } of all) detachAll();
    }
  });

  it("calls beforePatch only before the first listener on an address", () => {
    const patched: string[] = [];
    const listeners = new FunctionListeners<InvocationArguments, InvocationReturnValue, Hook>(
      (address, callbacks) => {
        const listener = Interceptor.attach(address, callbacks);
        Interceptor.flush();
        return listener;
      },
      undefined,
      (address) => patched.push(address.toString()),
    );
    const first = recordingHook(newSeen(), false);
    const second = recordingHook(newSeen(), true);
    try {
      listeners.add(cm.add_one, first);
      listeners.add(cm.add_one, second);
      expect(patched).toEqual([cm.add_one.toString()]);

      removeAll(listeners, [first, second]);
      listeners.add(cm.add_one, first);
      expect(patched).toEqual([cm.add_one.toString(), cm.add_one.toString()]);
    } finally {
      removeAll(listeners, [first]);
    }
  });

  it("passes errno to leave on both the JS and native-filtered paths", async () => {
    const errnos: number[] = [];
    const makeHook = (needsInvocationContext: boolean): FilteredHook => ({
      ...filteredHook("compare_ints", { needsInvocationContext }),
      leave(_context, returnValue, _call, errno) {
        errnos.push(returnValue.toInt32(), errno);
      },
    });
    const nativeHook = makeHook(false);
    const jsHook = makeHook(true);
    const listeners = nativeFilteringListeners();
    try {
      listeners.add(compareCm.compare_ints, nativeHook);
      await untilHooked(sortTwo, () => errnos.length > 0);
      errnos.length = 0;
      sortTwo();
      expect(errnos).toEqual([1, 2]);

      listeners.remove(compareCm.compare_ints, nativeHook);
      listeners.add(compareCm.compare_ints, jsHook);
      errnos.length = 0;
      await untilHooked(sortTwo, () => errnos.length > 0);
      errnos.length = 0;
      sortTwo();
      expect(errnos).toEqual([1, 2]);
    } finally {
      removeFiltered(listeners, [nativeHook, jsHook]);
    }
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

  describe("with native filtering", () => {
    it("checks the callerFilters in native code and passes the calls from their modules on", async () => {
      const listeners = nativeFilteringListeners();
      const hook = filteredHook("compare_ints");
      const debugSpy = spyOn(logger, "debug");
      try {
        listeners.add(compareCm.compare_ints, hook);
        await untilHooked(sortTwo, () => hook.seen.length > 0);
        hook.seen.length = 0;
        const filteredBefore = filteredCallCount(hook.stats);

        compareDirectly();
        compareDirectly();
        sortTwo();

        expect(debugSpy.mock.calls.map(([message]) => String(message))).toContain("Caller filter on compare_ints: checked in native code");
        expect(hook.seen).toEqual([LIBC, "1"]);
        expect(filteredCallCount(hook.stats) - filteredBefore).toBe(2);
        // dropped in native code, so `enter` never counted them itself
        expect(hook.stats.filteredCalls ?? 0).toBe(0);
      } finally {
        debugSpy.mockRestore();
        removeFiltered(listeners, [hook]);
      }
      // the native count stays with the hook once its listener is gone
      expect(hook.stats.nativeFilteredCalls).toBeUndefined();
      expect(hook.stats.filteredCalls).toBeGreaterThanOrEqual(2);
    });

    it("switches to the JS listener while a hook needs Frida's invocation context, and back", async () => {
      const listeners = nativeFilteringListeners();
      const hook = filteredHook("compare_ints");
      const contextHook = filteredHook("compare_ints_with_context", { needsInvocationContext: true });
      const debugSpy = spyOn(logger, "debug");
      const debugMessages = () => debugSpy.mock.calls.map(([message]) => String(message));
      try {
        listeners.add(compareCm.compare_ints, hook);
        listeners.add(compareCm.compare_ints, contextHook);
        expect(debugMessages()).toContain("Caller filter on compare_ints_with_context: checked in JS, as a hook needs Frida's invocation context");
        await untilHooked(sortTwo, () => contextHook.seen.length > 0);
        expect(hook.seen).toContain(LIBC);

        listeners.remove(compareCm.compare_ints, contextHook);
        expect(debugMessages()[debugMessages().length - 1]).toBe("Caller filter on compare_ints: checked in native code");
        hook.seen.length = 0;
        contextHook.seen.length = 0;
        await untilHooked(sortTwo, () => hook.seen.length > 0);
        expect(contextHook.seen).toEqual([]);
        expect(listeners.hooksAt(compareCm.compare_ints)).toEqual([hook]);
      } finally {
        debugSpy.mockRestore();
        removeFiltered(listeners, [hook, contextHook]);
      }
    });

    it("keeps the JS listener for a function with a hook without callerFilter", () => {
      const listeners = nativeFilteringListeners();
      const hook = filteredHook("compare_ints");
      const all = filteredHook("compare_ints_all");
      all.callerFilter.dispose();
      const unfiltered = { ...all, callerFilter: undefined } as unknown as FilteredHook;
      const debugSpy = spyOn(logger, "debug");
      try {
        listeners.add(compareCm.compare_ints, hook);
        listeners.add(compareCm.compare_ints, unfiltered);
        expect(debugSpy.mock.calls.map(([message]) => String(message))).toContain(
          "Caller filter on compare_ints_all: checked in JS, as a hook has no callerFilter",
        );
      } finally {
        debugSpy.mockRestore();
        listeners.remove(compareCm.compare_ints, unfiltered);
        removeFiltered(listeners, [hook]);
      }
    });

    (Process.arch === "arm64" ? it : it.skip)("passes the registers of each call on, on enter and on leave", async () => {
      const listeners = nativeFilteringListeners();
      const hook = filteredHook("compare_ints", { readsRegisters: true });
      const debugSpy = spyOn(logger, "debug");
      try {
        listeners.add(compareCm.compare_ints, hook);
        expect(debugSpy.mock.calls.map(([message]) => String(message))).toContain("Caller filter on compare_ints: checked in native code");
        await untilHooked(sortTwo, () => hook.seen.length > 1);

        expect(hook.registers!.slice(0, 2)).toEqual(["enter x0 = args[0]", "leave x0 1"]);
      } finally {
        debugSpy.mockRestore();
        removeFiltered(listeners, [hook]);
      }
    });

    (Process.arch === "arm64" ? it.skip : it)("keeps the JS listener for a hook that reads registers where they aren't passed on", () => {
      const listeners = nativeFilteringListeners();
      const hook = filteredHook("compare_ints", { readsRegisters: true });
      const debugSpy = spyOn(logger, "debug");
      try {
        listeners.add(compareCm.compare_ints, hook);
        expect(debugSpy.mock.calls.map(([message]) => String(message))).toContain(
          `Caller filter on compare_ints: checked in JS, as a hook reads CPU registers, and the native caller filter passes them on only on arm64, not on ${Process.arch}`,
        );
      } finally {
        debugSpy.mockRestore();
        removeFiltered(listeners, [hook]);
      }
    });
  });
});
