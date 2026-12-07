import ObjC from "frida-objc-bridge";
import { bitsFromNumber } from "../../../native/hook/nativeFloatArgs";
import { NativeCallerFilter } from "../../../native/nativeCallerFilter";
import { SwizzledBacktrace, swizzledCaller, symbolizeSwizzledFrames } from "../../../native/nativeStackTrace";
import { detectUnsafeContext } from "../../../native/unsafeContext";
import { countFilteredCall } from "../../../shared/hook/hook";
import { enterHookCode, leaveHookCode } from "../../../shared/hook/hookCodeGuard";
import { setTimeoutOnJsThread } from "../../../shared/jsThread";
import { EMPTY_STACK_TRACE, HookStackTrace, UnsafeContext } from "../../../shared/platformStackTrace";
import { sleepMilliseconds } from "../../../shared/utils";
import { argSlotType, objcValueKind } from "../objcTypes";
import { ObjcHook } from "./objcHook";

export type SwizzledObjcHook<C = unknown> = {
  hook: ObjcHook;
  callerFilter?: NativeCallerFilter;
  needsStackTrace: boolean;
  maxStackFrames: number;
  enterSwizzled(self: NativePointer, args: NativePointer[], stackTrace: HookStackTrace): C | undefined;
  leaveSwizzled(returnValue: NativePointer, call: C): void;
};

// How long a restored swizzle's callback must see no call before it is released
const RETIRED_SWIZZLE_IDLE_MS = 1000;

// `inFlight`: calls currently in the callback, `finished`: calls that left it
type SwizzledMethod<C> = {
  methodHandle: NativePointer;
  origImp: NativePointer;
  // kept alive while the method points to it, and after the restore until no thread can be inside it
  callback: NativeCallback<NativeCallbackReturnType, NativeCallbackArgumentType[]>;
  hooks: readonly SwizzledObjcHook<C>[];
  needsCaller: boolean;
  maxFrames: number;
  inFlight: number;
  finished: number;
};

// `finished`: the entry's `finished` count at the last check
type RetiredSwizzle = { entry: SwizzledMethod<unknown>; finished: number };

function updateSwizzledFlags<C>(entry: SwizzledMethod<C>): void {
  let needsCaller = false;
  let maxFrames = 0;
  for (let i = 0; i < entry.hooks.length; i++) {
    const h = entry.hooks[i];
    if (h.callerFilter !== undefined) needsCaller = true;
    if (h.needsStackTrace && h.maxStackFrames > maxFrames) maxFrames = h.maxStackFrames;
  }
  entry.needsCaller = needsCaller;
  entry.maxFrames = maxFrames;
}

function toCallbackType(slotType: string): NativeCallbackArgumentType {
  if (slotType === "float") return "float";
  if (slotType === "double") return "double";
  return "pointer";
}

function toReturnType(type: string): NativeFunctionReturnType {
  if (type === "void") return "void";
  return toCallbackType(argSlotType(type));
}

function rawToPointer(value: NativePointer | number, fridaType: NativeCallbackArgumentType | NativeFunctionReturnType): NativePointer {
  if (fridaType === "void") return ptr(0);
  if (typeof value === "number") return bitsFromNumber(value, fridaType === "float" ? 4 : 8);
  return value;
}

// Whether a swizzle can pass the method's arguments and return value on: not a struct, union or array by value.
// `encodedArgTypes` and `encodedReturnType` come from the method's type encoding, never from declared params.
export function canSwizzleObjcMethod(encodedArgTypes: string[], encodedReturnType: string): boolean {
  return !encodedArgTypes.some((t) => objcValueKind(t).kind === "unsupported") && objcValueKind(encodedReturnType).kind !== "unsupported";
}

// Manages Objective-C IMP swizzles via method_setImplementation, one NativeCallback per swizzled Method.
// A restored method's callback is kept until no thread can be inside it: a thread that objc_msgSend already sent to
// the callback, one in the original implementation (which can block for any time) or one returning through the
// callback still runs its code, which is freed with the script or by a GC. Released once no call is in flight and
// none finished for `idleMs`, which covers the short paths into the callback and back.
export class ObjcSwizzler<C = unknown> {
  private readonly methods = new Map<string, SwizzledMethod<C>>();
  private retired: RetiredSwizzle[] = [];
  private releaseScheduled = false;
  // set by restoreAll(), after which nothing is swizzled
  private restored = false;

  // `detectUnsafe` is replaced by tests
  constructor(
    private readonly idleMs = RETIRED_SWIZZLE_IDLE_MS,
    private readonly detectUnsafe: (ctx?: CpuContext) => UnsafeContext | undefined = detectUnsafeContext,
  ) {}

  // the restored swizzles whose callbacks are still kept
  get retiredCount(): number {
    return this.retired.length;
  }

  hooksAt(methodHandle: NativePointer): readonly SwizzledObjcHook<C>[] {
    return this.methods.get(methodHandle.toString())?.hooks ?? [];
  }

  // The NativeCallback a swizzled method points to, undefined if it isn't swizzled
  callbackAt(methodHandle: NativePointer): NativePointer | undefined {
    return this.methods.get(methodHandle.toString())?.callback;
  }

  // The callback and the call of the original implementation take the method's `encodedArgTypes` and
  // `encodedReturnType` from its type encoding: a declared type of another register class would corrupt the call.
  // Every hook of the Method shares them, and gets the arguments as raw register bits for its own decoders.
  add(methodHandle: NativePointer, origImp: NativePointer, encodedArgTypes: string[], encodedReturnType: string, hook: SwizzledObjcHook<C>): void {
    const key = methodHandle.toString();
    const existing = this.methods.get(key);
    if (existing) {
      existing.hooks = [...existing.hooks, hook];
      updateSwizzledFlags(existing);
      return;
    }
    if (this.restored) throw new Error("frooky is detaching");

    const slotTypes = encodedArgTypes.map((t) => toCallbackType(argSlotType(t)));
    const argFridaTypes: NativeCallbackArgumentType[] = ["pointer", "pointer", ...slotTypes];
    const retFridaType = toReturnType(encodedReturnType);
    const NativeFnCtor = NativeFunction as unknown as new (
      addr: NativePointer,
      ret: NativeFunctionReturnType,
      args: NativeCallbackArgumentType[],
    ) => (...args: unknown[]) => NativePointer | number | undefined;
    const origFn = new NativeFnCtor(origImp, retFridaType, argFridaTypes);

    const entry: SwizzledMethod<C> = {
      methodHandle,
      origImp,
      callback: undefined as unknown as NativeCallback<NativeCallbackReturnType, NativeCallbackArgumentType[]>,
      hooks: [hook],
      needsCaller: false,
      maxFrames: 0,
      inFlight: 0,
      finished: 0,
    };
    updateSwizzledFlags(entry);

    const NativeCbCtor = NativeCallback as unknown as new (
      fn: (...args: unknown[]) => unknown,
      ret: NativeFunctionReturnType,
      args: NativeCallbackArgumentType[],
    ) => NativeCallback<NativeCallbackReturnType, NativeCallbackArgumentType[]>;

    const detectUnsafe = this.detectUnsafe;
    entry.callback = new NativeCbCtor(
      function (this: CallbackContext, selfArg: unknown, cmdArg: unknown, ...rawArgs: unknown[]) {
        entry.inFlight++;
        try {
          return swizzled(this.context, selfArg as NativePointer, cmdArg as NativePointer, rawArgs);
        } finally {
          entry.inFlight--;
          entry.finished++;
        }
      },
      retFridaType,
      argFridaTypes,
    );

    // `ctx` holds only the registers a stack walk needs; its `sp` is an address on the calling thread's stack
    function swizzled(ctx: CpuContext, self: NativePointer, _cmd: NativePointer, rawArgs: unknown[]): unknown {
      const activeHooks = entry.hooks;
      const tid = enterHookCode();
      if (tid === undefined) {
        return origFn(self, _cmd, ...rawArgs);
      }

      const calls: [SwizzledObjcHook<C>, C][] = [];
      try {
        let backtrace: SwizzledBacktrace | undefined;
        // set when the stack is too small for a stack walk and symbolizing, as in IosStackTrace
        let skipped: UnsafeContext | undefined;
        if (entry.needsCaller || entry.maxFrames > 0) {
          const unsafeContext = detectUnsafe(ctx);
          if (unsafeContext === "signal-stack" || unsafeContext === "low-stack") skipped = unsafeContext;
          else backtrace = swizzledCaller(entry.maxFrames);
        }
        let methodArgs: NativePointer[] | undefined;
        let symbolizedFrames: string[] | undefined;

        for (let i = 0; i < activeHooks.length; i++) {
          const h = activeHooks[i];
          // Without a walk the caller is unknown: the callback's own return address is in Frida's trampoline. A hook
          // with a callerFilter records only calls whose caller matches, so it drops those.
          if (h.callerFilter && (!backtrace?.returnAddress || !h.callerFilter.matches(backtrace.returnAddress))) {
            countFilteredCall(h.hook);
            continue;
          }
          if (methodArgs === undefined) {
            methodArgs = new Array(rawArgs.length);
            for (let j = 0; j < rawArgs.length; j++) {
              methodArgs[j] = rawToPointer(rawArgs[j] as NativePointer | number, slotTypes[j]);
            }
          }
          let stackTrace: HookStackTrace = EMPTY_STACK_TRACE;
          if (h.needsStackTrace && skipped !== undefined && h.maxStackFrames > 0) {
            stackTrace = { javaStackTrace: [], nativeStackTrace: [], skipped };
          } else if (h.needsStackTrace && backtrace) {
            symbolizedFrames ??= symbolizeSwizzledFrames(backtrace.rawFrames, entry.maxFrames);
            stackTrace = {
              javaStackTrace: [],
              nativeStackTrace: h.maxStackFrames >= symbolizedFrames.length ? symbolizedFrames : symbolizedFrames.slice(0, h.maxStackFrames),
            };
          }
          const call = h.enterSwizzled(self, methodArgs, stackTrace);
          if (call !== undefined) calls.push([h, call]);
        }
      } finally {
        leaveHookCode(tid);
      }

      const retVal = origFn(self, _cmd, ...rawArgs);

      if (calls.length > 0) {
        const leaveTid = enterHookCode();
        if (leaveTid !== undefined) {
          try {
            const retPtr = rawToPointer(retVal as NativePointer | number, retFridaType);
            for (let i = 0; i < calls.length; i++) {
              const [h, call] = calls[i];
              if (entry.hooks.includes(h)) h.leaveSwizzled(retPtr, call);
            }
          } finally {
            leaveHookCode(leaveTid);
          }
        }
      }
      return retVal;
    }

    ObjC.api.method_setImplementation(methodHandle, entry.callback);
    this.methods.set(key, entry);
  }

  remove(methodHandle: NativePointer, hook: SwizzledObjcHook<C>): void {
    const key = methodHandle.toString();
    const entry = this.methods.get(key);
    if (!entry) return;
    entry.hooks = entry.hooks.filter((other) => other !== hook);
    if (entry.hooks.length > 0) {
      updateSwizzledFlags(entry);
      return;
    }
    this.methods.delete(key);
    this.restore(entry);
  }

  // Restores the original implementation of every swizzled method and resolves once no thread can be inside their
  // callbacks, with false if one still can after `timeoutMs`. Nothing is swizzled afterwards.
  async restoreAll(timeoutMs: number): Promise<boolean> {
    this.restored = true;
    for (const entry of this.methods.values()) this.restore(entry);
    this.methods.clear();
    const deadline = Date.now() + timeoutMs;
    while (this.retired.length > 0) {
      if (Date.now() >= deadline) return false;
      await sleepMilliseconds(Math.min(50, this.idleMs));
    }
    return true;
  }

  private restore(entry: SwizzledMethod<C>): void {
    ObjC.api.method_setImplementation(entry.methodHandle, entry.origImp);
    this.retired.push({ entry: entry as SwizzledMethod<unknown>, finished: entry.finished });
    this.scheduleRelease();
  }

  private scheduleRelease(): void {
    if (this.releaseScheduled) return;
    this.releaseScheduled = true;
    setTimeoutOnJsThread(() => {
      this.releaseScheduled = false;
      this.retired = this.retired.filter((retired) => {
        const { inFlight, finished } = retired.entry;
        const idle = inFlight === 0 && finished === retired.finished;
        retired.finished = finished;
        return !idle;
      });
      if (this.retired.length > 0) this.scheduleRelease();
    }, this.idleMs);
  }
}
