import { Hook, keepNativeFilteredCalls } from "../../shared/hook/hook";
import { logger } from "../../shared/logger";
import { NativeCallerFilter } from "../nativeCallerFilter";
import { cpuContextAt, cpuContextUnavailableReason, MAX_FILTERED_ARGS, ModuleRange, NativeFilteredListener } from "./nativeFilteredListener";

// One Interceptor listener per function runs all of its hooks: Frida's Interceptor keeps per-call data for only two
// listeners with both onEnter and onLeave, and skips every onLeave of a function with more of them.

// A hook that a function's listener runs: `enter` returns what `leave` gets for the same call, or undefined to skip
// `leave` for it. With a NativeFilteredListener, `context` only has `context`, the call's registers (see
// cpuContextAt()), and `returnAddress` on enter or `errno` on leave; `args` is an array of the first
// NativeFiltering.argCount() arguments.
export type FunctionHook<A, R, C = unknown> = {
  enter(context: InvocationContext, args: A): C | undefined;
  leave?(context: InvocationContext, returnValue: R, call: C): void;
  // checked in native code where NativeFiltering allows it; `enter` checks it again, as the listener passes a call on
  // if any hook's filter matches
  callerFilter?: NativeCallerFilter;
};

// What FunctionListeners needs to know of a hook to check the callerFilters of a function in native code, with a
// NativeFilteredListener, if every hook has one: a call no filter matches then never enters JavaScript.
export type NativeFiltering<H> = {
  // why the hook needs Frida's own invocation context, e.g. for a stack walk, or undefined if it doesn't
  jsListenerReason(hook: H): string | undefined;
  // how many of the first arguments the hook reads from `args`
  argCount(hook: H): number;
  // whether the hook reads registers from `context.context`, other than `sp`
  readsRegisters(hook: H): boolean;
  // the hook whose `filteredCalls` count the calls dropped in native code
  statsHook(hook: H): Hook;
  // e.g. `-[NSString length]`, for the debug log of which listener the function got
  describe(hook: H): string;
};

export type FunctionCallbacks<A, R> = {
  onEnter: (this: InvocationContext, args: A) => void;
  onLeave?: (this: InvocationContext, returnValue: R) => void;
};

// `hooks` is replaced, never changed, so a call runs the hooks that were there when it entered. `native` is set while
// the callerFilters run in native code, else `listener` is the JS listener, with an onLeave if `withLeave`.
type HookedFunction<H> = {
  address: NativePointer;
  listener?: InvocationListener;
  native?: NativeFilteredListener;
  hooks: readonly H[];
  withLeave: boolean;
};

// the hooks a call entered and what each `enter` returned
type HookCalls<H> = [H, unknown][];

// the modules of all callerFilters of `hooks`
function callerRanges<H extends { callerFilter?: NativeCallerFilter }>(hooks: readonly H[]): ModuleRange[] {
  return hooks.flatMap((hook) => hook.callerFilter?.moduleRanges ?? []);
}

// `A` and `R` are the arguments and return value the listener gets, e.g. Frida's or the Swift bridge's. NativeFiltering
// only suits Frida's: a NativeFilteredListener passes NativePointers.
export class FunctionListeners<A, R, H extends FunctionHook<A, R>> {
  private readonly functions = new Map<string, HookedFunction<H>>();

  // `attach` attaches the JS callbacks to the function at an address, e.g. Interceptor.attach(); `hook` is the one being
  // added, which tells e.g. the function's symbol. Without `nativeFiltering`, every function gets the JS listener.
  constructor(
    private readonly attach: (address: NativePointer, callbacks: FunctionCallbacks<A, R>, hook: H) => InvocationListener,
    private readonly nativeFiltering?: NativeFiltering<H>,
  ) {}

  hooksAt(address: NativePointer): readonly H[] {
    return this.functions.get(address.toString())?.hooks ?? [];
  }

  // Throws if the function can't be hooked; the function's other hooks stay hooked
  add(address: NativePointer, hook: H): void {
    const key = address.toString();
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
    if (this.nativeFiltering && hook.callerFilter) {
      hook.callerFilter.onChange = () => {
        const current = this.functions.get(key);
        current?.native?.setRanges(callerRanges(current.hooks));
      };
    }
  }

  remove(address: NativePointer, hook: H): void {
    const key = address.toString();
    const hooked = this.functions.get(key);
    if (!hooked || !hooked.hooks.includes(hook)) return;
    if (this.nativeFiltering) keepNativeFilteredCalls(this.nativeFiltering.statsHook(hook));
    hooked.hooks = hooked.hooks.filter((other) => other !== hook);
    if (hooked.hooks.length > 0) {
      // the remaining hooks may now fit a NativeFilteredListener
      if (this.nativeFiltering) this.tryUpdateListener(hooked, hooked.hooks[0]);
      return;
    }
    this.detachListener(hooked, false);
    this.functions.delete(key);
  }

  // Why `hooks` need the JS listener, or undefined if a NativeFilteredListener can run them
  private jsListenerReason(hooks: readonly H[]): string | undefined {
    const nativeFiltering = this.nativeFiltering;
    if (!nativeFiltering) return "native filtering is off";
    for (const hook of hooks) {
      if (!hook.callerFilter) return "a hook has no callerFilter";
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

  // Attaches the listener the hooks of `hooked` need, replacing the attached one if it's the other kind: a
  // NativeFilteredListener if jsListenerReason() finds no reason against it, else the JS listener, with an onLeave once
  // a hook has a `leave`. `hook` names the function in the debug log. Throws if the Interceptor can't hook the function.
  private updateListener(hooked: HookedFunction<H>, hook: H): void {
    const { hooks } = hooked;
    let reason = this.jsListenerReason(hooks);
    if (reason === undefined) {
      const nativeFiltering = this.nativeFiltering!;
      const argCount = Math.max(0, ...hooks.map((other) => nativeFiltering.argCount(other)));
      if (!hooked.native) {
        this.detachListener(hooked, true);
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
        if (fromNative) this.detachListener(hooked, true);
        // a JS listener is replaced only after its successor is attached, so its hooks stay hooked if that fails
        const previous = hooked.listener;
        hooked.listener = this.attach(hooked.address, this.callbacks(hooked, withLeave), hook);
        hooked.withLeave = withLeave;
        previous?.detach();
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

  // updateListener() for hooks that were hooked before, which stay hooked by the attached listener if it fails
  private tryUpdateListener(hooked: HookedFunction<H>, hook: H): void {
    try {
      this.updateListener(hooked, hook);
    } catch (e) {
      logger.warn(`Failed to update the hook of ${this.nativeFiltering?.describe(hook) ?? hooked.address}: ${e}`);
    }
  }

  // `beforeAttach`: another listener is attached to the function next
  private detachListener(hooked: HookedFunction<H>, beforeAttach: boolean): void {
    if (hooked.native) {
      for (const hook of hooked.hooks) keepNativeFilteredCalls(this.nativeFiltering!.statsHook(hook));
      hooked.native.detach();
    } else if (hooked.listener) {
      hooked.listener.detach();
      // see NativeFilteredListener.detach()
      if (beforeAttach) Interceptor.flush();
    }
    hooked.native = undefined;
    hooked.listener = undefined;
    hooked.withLeave = false;
  }

  // The hooks' calls for leaveNative(), or undefined if none has a `leave`, which skips the callback into JS on leave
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
    for (let i = 0; i < hooks.length; i++) {
      const hook = hooks[i];
      const call = hook.enter(context, hookArgs);
      if (call === undefined || !hook.leave) continue;
      (calls ??= []).push([hook, call]);
    }
    return calls;
  }

  private leaveNative(hooked: HookedFunction<H>, calls: HookCalls<H>, returnValue: NativePointer, errno: number, cpu: NativePointer): void {
    const context = { errno, context: cpuContextAt(cpu) } as unknown as InvocationContext;
    for (const [hook, call] of calls) {
      // not for a hook removed during the call
      if (hook.leave && hooked.hooks.includes(hook)) hook.leave(context, returnValue as unknown as R, call);
    }
  }

  private callbacks(hooked: HookedFunction<H>, withLeave: boolean): FunctionCallbacks<A, R> {
    // per-call state lives on `this` (Frida's invocation context): another thread or a recursive call can enter the
    // function between onEnter and onLeave
    const onEnter = function (this: InvocationContext, args: A) {
      const calls: HookCalls<H> = [];
      for (const hook of hooked.hooks) {
        const call = hook.enter(this, args);
        if (call !== undefined) calls.push([hook, call]);
      }
      this.hookCalls = calls.length > 0 ? calls : undefined;
    };
    if (!withLeave) return { onEnter };
    const onLeave = function (this: InvocationContext, returnValue: R) {
      const calls: HookCalls<H> | undefined = this.hookCalls;
      if (!calls) return;
      for (const [hook, call] of calls) {
        // not for a hook removed during the call
        if (hook.leave && hooked.hooks.includes(hook)) hook.leave(this, returnValue, call);
      }
    };
    return { onEnter, onLeave };
  }
}
