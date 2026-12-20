import ObjC from "frida-objc-bridge";
import { NativeCallerFilter } from "../../../gum/nativeCallerFilter";
import { bitsFromNumber } from "../../../gum/nativeFloatArgs";
import { SwizzledBacktrace, swizzledCaller, symbolizeSwizzledFrames } from "../../../gum/nativeStackTrace";
import { detectUnsafeContext } from "../../../gum/unsafeContext";
import { countFilteredCall } from "../../../shared/hook/hook";
import { enterHookCode, leaveHookCode } from "../../../shared/hook/hookCodeGuard";
import { setTimeoutOnJsThread } from "../../../shared/jsThread";
import { EMPTY_STACK_TRACE, HookStackTrace, UnsafeContext } from "../../../shared/platformStackTrace";
import { sleepMilliseconds } from "../../../shared/utils";
import { canPassOnStructs, planArgPlaces, writeStruct } from "../objcStructs";
import { ObjcCallTypes, ObjcMethodSignature, StructLayout } from "../objcTypeEncoding";
import { argSlotType, objcValueKind, planMethodArgSlots } from "../objcTypes";
import { ObjcHook } from "./objcHook";

export type SwizzledObjcHook<C = unknown> = {
  hook: ObjcHook;
  callerFilter?: NativeCallerFilter;
  needsStackTrace: boolean;
  maxStackFrames: number;
  enterSwizzled(self: NativePointer, args: NativePointer[], stackTrace: HookStackTrace): C | undefined;
  leaveSwizzled(returnValue: NativePointer, call: C): void;
};

export type SwizzleCallTypes = ObjcCallTypes & Pick<ObjcMethodSignature, "structLayouts">;

const RETIRED_SWIZZLE_IDLE_MS = 1000;

type SwizzledMethod<C> = {
  methodHandle: NativePointer;
  origImp: NativePointer;
  // Retained until the method is restored and no thread can still be executing inside it.
  callback: NativeCallback<NativeCallbackReturnType, NativeCallbackArgumentType[]>;
  hooks: readonly SwizzledObjcHook<C>[];
  needsCaller: boolean;
  maxFrames: number;
  inFlight: number;
  finished: number;
};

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

// A register is passed on as a whole. On the stack, an argument takes its own size, which moves the ones after it.
export function callbackArgTypes(encodedArgTypes: string[]): NativeCallbackArgumentType[] {
  const argSlots = planMethodArgSlots(encodedArgTypes);
  return encodedArgTypes.map((type, i) => {
    const slot = argSlots[i];
    const callbackType = toCallbackType(argSlotType(type));
    if (callbackType !== "pointer" || slot.kind !== "stack" || slot.byteLength === 8) return callbackType;
    return `uint${slot.byteLength * 8}` as "uint8" | "uint16" | "uint32";
  });
}

function rawToPointer(
  value: NativePointer | number | unknown[],
  fridaType: NativeCallbackArgumentType | NativeFunctionReturnType,
  layout?: StructLayout,
): NativePointer {
  if (Array.isArray(value)) return layout ? writeStruct(layout, value) : ptr(0);
  if (fridaType === "void") return ptr(0);
  if (typeof value !== "number") return value;
  return fridaType === "float" || fridaType === "double" ? bitsFromNumber(value, fridaType === "float" ? 4 : 8) : ptr(value);
}

// The types a swizzle passes a call on with, or undefined if it can't. They come from the type encoding: a declared type in
// a different register class would corrupt the call.
export function swizzleCallTypes(
  hook: Pick<ObjcHook, "encodedArgTypes" | "encodedReturnType" | "structCallTypes" | "structLayouts">,
): SwizzleCallTypes | undefined {
  const { encodedArgTypes, encodedReturnType, structCallTypes, structLayouts } = hook;
  if ([...encodedArgTypes, encodedReturnType].some((type) => objcValueKind(type).kind === "unsupported")) {
    const canPassOn = structCallTypes && canPassOnStructs(planArgPlaces(encodedArgTypes, structLayouts?.args));
    return canPassOn ? { ...structCallTypes, structLayouts } : undefined;
  }
  return { argTypes: callbackArgTypes(encodedArgTypes), returnType: toReturnType(encodedReturnType) };
}

// Swizzles via method_setImplementation, deferring callback release until no call is in flight and none finished for idleMs.
export class ObjcSwizzler<C = unknown> {
  private readonly methods = new Map<string, SwizzledMethod<C>>();
  private retired: RetiredSwizzle[] = [];
  private releaseScheduled = false;
  private restored = false;

  constructor(
    private readonly idleMs = RETIRED_SWIZZLE_IDLE_MS,
    private readonly detectUnsafe: (ctx?: CpuContext) => UnsafeContext | undefined = detectUnsafeContext,
  ) {}

  get retiredCount(): number {
    return this.retired.length;
  }

  hooksAt(methodHandle: NativePointer): readonly SwizzledObjcHook<C>[] {
    return this.methods.get(methodHandle.toString())?.hooks ?? [];
  }

  callbackAt(methodHandle: NativePointer): NativePointer | undefined {
    return this.methods.get(methodHandle.toString())?.callback;
  }

  add(methodHandle: NativePointer, origImp: NativePointer, callTypes: SwizzleCallTypes, hook: SwizzledObjcHook<C>): void {
    const key = methodHandle.toString();
    const existing = this.methods.get(key);
    if (existing) {
      existing.hooks = [...existing.hooks, hook];
      updateSwizzledFlags(existing);
      return;
    }
    if (this.restored) throw new Error("frooky is detaching");

    const slotTypes = callTypes.argTypes as NativeCallbackArgumentType[];
    const argFridaTypes: NativeCallbackArgumentType[] = ["pointer", "pointer", ...slotTypes];
    const retFridaType = callTypes.returnType;
    const { structLayouts } = callTypes;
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

    function swizzled(ctx: CpuContext, self: NativePointer, _cmd: NativePointer, rawArgs: unknown[]): unknown {
      const activeHooks = entry.hooks;
      const tid = enterHookCode();
      if (tid === undefined) {
        return origFn(self, _cmd, ...rawArgs);
      }

      const calls: [SwizzledObjcHook<C>, C][] = [];
      try {
        let backtrace: SwizzledBacktrace | undefined;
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
          // Without a stack walk the caller is unknown (the callback's return address is Frida's trampoline), so callerFilter drops the call.
          if (h.callerFilter && (!backtrace?.returnAddress || !h.callerFilter.matches(backtrace.returnAddress))) {
            countFilteredCall(h.hook);
            continue;
          }
          if (methodArgs === undefined) {
            methodArgs = new Array(rawArgs.length);
            for (let j = 0; j < rawArgs.length; j++) {
              methodArgs[j] = rawToPointer(rawArgs[j] as NativePointer | number, slotTypes[j], structLayouts?.args[j]);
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
            const retPtr = rawToPointer(retVal as NativePointer | number, retFridaType, structLayouts?.returns);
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
