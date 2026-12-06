// One Interceptor listener per function runs all of its hooks: Frida's Interceptor keeps per-call data for only two
// listeners with both onEnter and onLeave, and skips every onLeave of a function with more of them.

// A hook that a function's listener runs: `enter` returns what `leave` gets for the same call, or undefined to skip
// `leave` for it
export type FunctionHook<A, R, C = unknown> = {
  enter(context: InvocationContext, args: A): C | undefined;
  leave?(context: InvocationContext, returnValue: R, call: C): void;
};

export type FunctionCallbacks<A, R> = {
  onEnter: (this: InvocationContext, args: A) => void;
  onLeave?: (this: InvocationContext, returnValue: R) => void;
};

// `hooks` is replaced, never changed, so a call runs the hooks that were there when it entered
type HookedFunction<H> = { listener: InvocationListener; hooks: readonly H[]; withLeave: boolean };

// `A` and `R` are the arguments and return value the listener gets, e.g. Frida's or the Swift bridge's
export class FunctionListeners<A, R, H extends FunctionHook<A, R>> {
  private readonly functions = new Map<string, HookedFunction<H>>();

  // `attach` attaches the callbacks to the function at an address, e.g. Interceptor.attach(); `hook` is the one being
  // added, which tells e.g. the function's symbol
  constructor(private readonly attach: (address: NativePointer, callbacks: FunctionCallbacks<A, R>, hook: H) => InvocationListener) {}

  hooksAt(address: NativePointer): readonly H[] {
    return this.functions.get(address.toString())?.hooks ?? [];
  }

  // Throws, and changes nothing, if `attach` fails
  add(address: NativePointer, hook: H): void {
    const key = address.toString();
    const current = this.functions.get(key);
    const withLeave = hook.leave !== undefined || (current?.withLeave ?? false);
    if (current && current.withLeave === withLeave) {
      current.hooks = [...current.hooks, hook];
      return;
    }
    // a new function, or the first hook of one with a `leave`, which needs a listener with onLeave
    const hooked: HookedFunction<H> = { listener: undefined as unknown as InvocationListener, hooks: [...(current?.hooks ?? []), hook], withLeave };
    hooked.listener = this.attach(address, this.callbacks(hooked), hook);
    current?.listener.detach();
    this.functions.set(key, hooked);
  }

  remove(address: NativePointer, hook: H): void {
    const key = address.toString();
    const hooked = this.functions.get(key);
    if (!hooked) return;
    hooked.hooks = hooked.hooks.filter((other) => other !== hook);
    if (hooked.hooks.length > 0) return;
    hooked.listener.detach();
    this.functions.delete(key);
  }

  private callbacks(hooked: HookedFunction<H>): FunctionCallbacks<A, R> {
    // per-call state lives on `this` (Frida's invocation context): another thread or a recursive call can enter the
    // function between onEnter and onLeave
    const onEnter = function (this: InvocationContext, args: A) {
      const calls: [H, unknown][] = [];
      for (const hook of hooked.hooks) {
        const call = hook.enter(this, args);
        if (call !== undefined) calls.push([hook, call]);
      }
      this.hookCalls = calls.length > 0 ? calls : undefined;
    };
    if (!hooked.withLeave) return { onEnter };
    const onLeave = function (this: InvocationContext, returnValue: R) {
      const calls: [H, unknown][] | undefined = this.hookCalls;
      if (!calls) return;
      for (const [hook, call] of calls) {
        // not for a hook removed during the call
        if (hook.leave && hooked.hooks.includes(hook)) hook.leave(this, returnValue, call);
      }
    };
    return { onEnter, onLeave };
  }
}
