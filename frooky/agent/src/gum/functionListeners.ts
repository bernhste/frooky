import { closeCallGroup, openCallGroup } from "../shared/event/callGroup";
import type { Hook } from "../shared/hook/hook";
import { countFilteredCall, keepNativeFilteredCalls } from "../shared/hook/hook";
import { logger } from "../shared/logger";
import { KEEP_LAST_LISTENER } from "./interceptorWorkarounds";
import type { NativeCallerFilter } from "./nativeCallerFilter";
import type { ModuleRange } from "./nativeFilteredListener";
import { cpuContextAt, cpuContextUnavailableReason, MAX_FILTERED_ARGS, NativeFilteredListener } from "./nativeFilteredListener";

// One Interceptor listener per function runs all of its hooks: Frida's Interceptor keeps per-call data for only two
// listeners with both onEnter and onLeave, and skips every onLeave of a function with more of them.

// `enter` returns per-call state passed to `leave`, or undefined to skip `leave`.
export type FunctionHook<A, R, C = unknown> = {
  enter(context: InvocationContext, args: A): C | undefined;
  leave?(context: InvocationContext, returnValue: R, call: C, errno: number): void;
  // Both run after the `enter` or `leave` of all hooks, so that every hook sees the values of the caller and the function.
  // Needs a JS listener: a NativeFilteredListener only passes copies of the values.
  changeArgs?(context: InvocationContext, args: A, call: C): void;
  changeResult?(context: InvocationContext, returnValue: R, call: C): void;
  // Checked in native code when allowed, and re-checked in `enter` because the listener forwards calls matching any hook.
  callerFilter?: NativeCallerFilter;
};

export type NativeFiltering<H> = {
  jsListenerReason(hook: H): string | undefined;
  argCount(hook: H): number;
  // Excludes sp, which NativeFilteredListener always provides.
  readsRegisters(hook: H): boolean;
  statsHook(hook: H): Hook;
  describe(hook: H): string;
};

export type FunctionCallbacks<A, R> = {
  onEnter: (this: InvocationContext, args: A) => void;
  onLeave?: (this: InvocationContext, returnValue: R) => void;
};

// `hooks` is replaced on write so in-flight calls run the hooks active at entry.
type HookedFunction<H> = {
  address: NativePointer;
  listener?: InvocationListener;
  native?: NativeFilteredListener;
  hooks: readonly H[];
  withLeave: boolean;
};

// The kept listener of each function without hooks (KEEP_LAST_LISTENER), at most one so that it leaves the function's other
// listeners their per-call data.
const idleListeners = new Map<string, { owner: unknown; release: () => void }>();

type HookCalls<H> = [H, unknown][];

function callerRanges<H extends { callerFilter?: NativeCallerFilter }>(hooks: readonly H[]): ModuleRange[] {
  return hooks.flatMap((hook) => hook.callerFilter?.moduleRanges ?? []);
}

// Plain loop to avoid closure allocation on every call of a hot function.
function passesAnyCallerFilter<H extends { callerFilter?: NativeCallerFilter }>(hooks: readonly H[], returnAddress: NativePointer): boolean {
  for (let i = 0; i < hooks.length; i++) {
    const callerFilter = hooks[i].callerFilter;
    if (!callerFilter || callerFilter.matches(returnAddress)) return true;
  }
  return false;
}

export class FunctionListeners<A, R, H extends FunctionHook<A, R>> {
  private readonly functions = new Map<string, HookedFunction<H>>();

  constructor(
    private readonly attach: (address: NativePointer, callbacks: FunctionCallbacks<A, R>, hook: H, hooks: () => readonly H[]) => InvocationListener,
    private readonly nativeFiltering?: NativeFiltering<H>,
    private readonly beforePatch?: (address: NativePointer) => void,
    private readonly keepLastListener = KEEP_LAST_LISTENER,
  ) {}

  hooksAt(address: NativePointer): readonly H[] {
    return this.functions.get(address.strip().toString())?.hooks ?? [];
  }

  add(address: NativePointer, hook: H): void {
    const key = address.strip().toString();
    const hooked: HookedFunction<H> = this.functions.get(key) ?? { address, hooks: [], withLeave: false };
    const previousHooks = hooked.hooks;
    hooked.hooks = [...previousHooks, hook];
    try {
      this.updateListener(hooked, hook);
    } catch (e) {
      hooked.hooks = previousHooks;
      if (previousHooks.length > 0) this.tryUpdateListener(hooked, previousHooks[0]);
      throw e;
    }
    this.functions.set(key, hooked);
    if (idleListeners.get(key)?.owner === this) idleListeners.delete(key);
    if (this.nativeFiltering && hook.callerFilter) {
      hook.callerFilter.onChange = () => {
        const current = this.functions.get(key);
        current?.native?.setRanges(callerRanges(current.hooks));
      };
    }
  }

  remove(address: NativePointer, hook: H): void {
    const key = address.strip().toString();
    const hooked = this.functions.get(key);
    if (!hooked || !hooked.hooks.includes(hook)) return;
    if (this.nativeFiltering) keepNativeFilteredCalls(this.nativeFiltering.statsHook(hook));
    hooked.hooks = hooked.hooks.filter((other) => other !== hook);
    if (hooked.hooks.length > 0) {
      // The remaining hooks may now qualify for a NativeFilteredListener.
      if (this.nativeFiltering) this.tryUpdateListener(hooked, hooked.hooks[0]);
      return;
    }
    const release = () => {
      this.detachListener(hooked);
      this.functions.delete(key);
    };
    if (!this.keepLastListener) return release();
    idleListeners.get(key)?.release();
    idleListeners.set(key, { owner: this, release });
  }

  private jsListenerReason(hooks: readonly H[]): string | undefined {
    const nativeFiltering = this.nativeFiltering;
    if (!nativeFiltering) return "native filtering is off";
    for (const hook of hooks) {
      if (!hook.callerFilter) return "a hook has no callerFilter";
      if (hook.changeArgs || hook.changeResult) return "a hook sets values";
      const reason = nativeFiltering.jsListenerReason(hook);
      if (reason !== undefined) return reason;
      if (nativeFiltering.argCount(hook) > MAX_FILTERED_ARGS) return `a hook reads more than ${MAX_FILTERED_ARGS} arguments`;
      if (nativeFiltering.readsRegisters(hook)) {
        const unavailable = cpuContextUnavailableReason();
        if (unavailable !== undefined) return `a hook reads CPU registers, and ${unavailable}`;
      }
    }
    return undefined;
  }

  private updateListener(hooked: HookedFunction<H>, hook: H): void {
    const { hooks } = hooked;
    if (!hooked.native && !hooked.listener) this.beforePatch?.(hooked.address);
    let reason = this.jsListenerReason(hooks);
    if (reason === undefined) {
      const nativeFiltering = this.nativeFiltering!;
      const argCount = Math.max(0, ...hooks.map((other) => nativeFiltering.argCount(other)));
      if (!hooked.native) {
        this.detachListener(hooked);
        try {
          hooked.native = new NativeFilteredListener(
            hooked.address,
            callerRanges(hooks),
            argCount,
            (args, returnAddress, sp, cpu) => this.enterNative(hooked, args, returnAddress, sp, cpu),
            (calls, returnValue, errno, cpu) => this.leaveNative(hooked, calls as HookCalls<H>, returnValue, errno, cpu),
          );
          logger.debug(`Caller filter on ${nativeFiltering.describe(hook)}: checked in native code`);
        } catch (e) {
          reason = `the native caller filter failed: ${e}`;
        }
      } else {
        hooked.native.setRanges(callerRanges(hooks));
        hooked.native.setArgCount(argCount);
      }
    }
    if (reason !== undefined) {
      const withLeave = hooks.some((other) => other.leave !== undefined);
      if (hooked.native || !hooked.listener || (withLeave && !hooked.withLeave)) {
        const fromNative = hooked.native !== undefined;
        if (fromNative) this.detachListener(hooked);
        // Attach the replacement before detaching the old JS listener so existing hooks survive attach failure.
        const previous = hooked.listener;
        hooked.listener = this.attach(hooked.address, this.callbacks(hooked, withLeave), hook, () => hooked.hooks);
        hooked.withLeave = withLeave;
        if (previous) {
          previous.detach();
          Interceptor.flush();
        }
        if (this.nativeFiltering && hooks.some((other) => other.callerFilter)) {
          logger.debug(`Caller filter on ${this.nativeFiltering.describe(hook)}: checked in JS, as ${reason}`);
        }
      }
    }
    const native = hooked.native;
    if (!native) return;
    for (const other of hooks) {
      const statsHook = this.nativeFiltering!.statsHook(other);
      if (statsHook.nativeFilteredCalls) continue;
      const before = native.filteredCalls;
      statsHook.nativeFilteredCalls = () => native.filteredCalls - before;
    }
  }

  private tryUpdateListener(hooked: HookedFunction<H>, hook: H): void {
    try {
      this.updateListener(hooked, hook);
    } catch (e) {
      logger.warn(`Failed to update the hook of ${this.nativeFiltering?.describe(hook) ?? hooked.address}: ${e}`);
    }
  }

  private detachListener(hooked: HookedFunction<H>): void {
    if (hooked.native) {
      for (const hook of hooked.hooks) keepNativeFilteredCalls(this.nativeFiltering!.statsHook(hook));
      hooked.native.detach();
    } else if (hooked.listener) {
      hooked.listener.detach();
      // Commit detach immediately so subsequent calls or a replacement listener on this address see it; see NativeFilteredListener.detach().
      Interceptor.flush();
    }
    hooked.native = undefined;
    hooked.listener = undefined;
    hooked.withLeave = false;
  }

  // Returns undefined when no hook has a leave handler so the CModule skips the JS leave callback.
  private enterNative(
    hooked: HookedFunction<H>,
    args: NativePointer[],
    returnAddress: NativePointer,
    sp: NativePointer,
    cpu: NativePointer,
  ): HookCalls<H> | undefined {
    const context = { returnAddress, context: cpuContextAt(cpu) ?? ({ sp } as CpuContext) } as InvocationContext;
    const hookArgs = args as unknown as A;
    let calls: HookCalls<H> | undefined;
    const hooks = hooked.hooks;
    const tid = hooks.length > 1 ? Process.getCurrentThreadId() : undefined;
    const grouped = tid !== undefined && openCallGroup(tid);
    try {
      for (let i = 0; i < hooks.length; i++) {
        const hook = hooks[i];
        const call = hook.enter(context, hookArgs);
        if (call === undefined || !hook.leave) continue;
        (calls ??= []).push([hook, call]);
      }
    } finally {
      if (grouped) closeCallGroup(tid);
    }
    return calls;
  }

  private leaveNative(hooked: HookedFunction<H>, calls: HookCalls<H>, returnValue: NativePointer, errno: number, cpu: NativePointer): void {
    const context = { errno, context: cpuContextAt(cpu) } as unknown as InvocationContext;
    const tid = calls.length > 1 ? Process.getCurrentThreadId() : undefined;
    const grouped = tid !== undefined && openCallGroup(tid);
    try {
      for (let i = 0; i < calls.length; i++) {
        const [hook, call] = calls[i];
        // Skip hooks removed during the call.
        if (hook.leave && hooked.hooks.includes(hook)) hook.leave(context, returnValue as unknown as R, call, errno);
      }
    } finally {
      if (grouped) closeCallGroup(tid);
    }
  }

  private callbacks(hooked: HookedFunction<H>, withLeave: boolean): FunctionCallbacks<A, R> {
    const nativeFiltering = this.nativeFiltering;
    // Per-call state is stored on `this` (Frida's invocation context) for thread safety and recursion. Frida gives no other
    // call a context with properties of its own, and creating a new one takes as long as calling the listener, so only a
    // recorded call sets one.
    const onEnter = function (this: InvocationContext, args: A) {
      const hooks = hooked.hooks;
      if (nativeFiltering && !passesAnyCallerFilter(hooks, this.returnAddress)) {
        for (let i = 0; i < hooks.length; i++) countFilteredCall(nativeFiltering.statsHook(hooks[i]));
        return;
      }
      let calls: HookCalls<H> | undefined;
      let changes: HookCalls<H> | undefined;
      const tid = hooks.length > 1 ? this.threadId : undefined;
      const grouped = tid !== undefined && openCallGroup(tid);
      try {
        for (let i = 0; i < hooks.length; i++) {
          const hook = hooks[i];
          const call = hook.enter(this, args);
          if (call === undefined) continue;
          if (hook.leave) (calls ??= []).push([hook, call]);
          if (hook.changeArgs) (changes ??= []).push([hook, call]);
        }
      } finally {
        if (grouped) closeCallGroup(tid);
      }
      if (changes) for (const [hook, call] of changes) hook.changeArgs!(this, args, call);
      if (calls) this.hookCalls = calls;
    };
    if (!withLeave) return { onEnter };
    const onLeave = function (this: InvocationContext, returnValue: R) {
      const calls: HookCalls<H> | undefined = this.hookCalls;
      if (!calls) return;
      // Capture errno before any agent code can clobber it.
      const errno = (this as UnixInvocationContext).errno ?? 0;
      let changes: HookCalls<H> | undefined;
      const tid = calls.length > 1 ? this.threadId : undefined;
      const grouped = tid !== undefined && openCallGroup(tid);
      try {
        for (let i = 0; i < calls.length; i++) {
          const [hook, call] = calls[i];
          // Skip hooks removed during the call.
          if (!hook.leave || !hooked.hooks.includes(hook)) continue;
          hook.leave(this, returnValue, call, errno);
          if (hook.changeResult) (changes ??= []).push(calls[i]);
        }
      } finally {
        if (grouped) closeCallGroup(tid);
      }
      if (changes) for (const [hook, call] of changes) hook.changeResult!(this, returnValue, call);
    };
    return { onEnter, onLeave };
  }
}
