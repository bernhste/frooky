import ObjC from "frida-objc-bridge";
import { NativeCallerFilter } from "../../../gum/nativeCallerFilter";
import { bitsFromNumber } from "../../../gum/nativeFloatArgs";
import { swizzledStackFrames } from "../../../gum/nativeStackTrace";
import { detectUnsafeContext } from "../../../gum/unsafeContext";
import { countFilteredCall } from "../../../shared/hook/hook";
import { enterHookCode, leaveHookCode } from "../../../shared/hook/hookCodeGuard";
import { setTimeoutOnJsThread } from "../../../shared/jsThread";
import { logger } from "../../../shared/logger";
import { EMPTY_STACK_TRACE, HookStackTrace, UnsafeContext } from "../../../shared/platformStackTrace";
import { sleepMilliseconds } from "../../../shared/utils";
import { canPassOnStructs, planArgPlaces, writeStruct } from "../objcStructs";
import { ObjcCallTypes, ObjcMethodSignature, StructLayout } from "../objcTypeEncoding";
import { describeObjcHook } from "./objcHook";
import { argSlotType, objcValueKind, planMethodArgSlots } from "../objcTypes";
import { ObjcHook } from "./objcHook";

export type SwizzledObjcHook<C = unknown> = {
  hook: ObjcHook;
  callerFilter?: NativeCallerFilter;
  needsStackTrace: boolean;
  maxStackFrames: number;
  enterSwizzled(self: NativePointer, args: NativePointer[], buildStackTrace: () => HookStackTrace): C | undefined;
  leaveSwizzled(returnValue: NativePointer, call: C): void;
  // `set` writes into the arguments the original implementation is called with, and replaces its result.
  changeSwizzledArgs?(rawArgs: (NativePointer | number)[], call: C): void;
  changeSwizzledReturn?(returnValue: NativePointer | number, call: C): NativePointer | number | undefined;
};

export type SwizzleCallTypes = ObjcCallTypes & Pick<ObjcMethodSignature, "structLayouts">;

const noStackTrace = (): HookStackTrace => EMPTY_STACK_TRACE;

const RETIRED_SWIZZLE_IDLE_MS = 1000;

type SwizzledMethod<C> = {
  methodHandle: NativePointer;
  classHandle?: NativePointer;
  origImp: NativePointer;
  // Retained until the method is restored and no thread can still be executing inside it.
  callback: NativeCallback<NativeCallbackReturnType, NativeCallbackArgumentType[]>;
  hooks: readonly SwizzledObjcHook<C>[];
  maxFrames: number;
  inFlight: number;
  finished: number;
};

type RetiredSwizzle = { entry: SwizzledMethod<unknown>; finished: number };

function mostStackFrames(hooks: readonly SwizzledObjcHook[]): number {
  return Math.max(0, ...hooks.map((h) => (h.needsStackTrace ? h.maxStackFrames : 0)));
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

let replaceMethod: NativeFunction<NativePointer, [NativePointer, NativePointer, NativePointer, NativePointer]> | undefined;

// method_setImplementation() doesn't know the class of the method, so it flushes the method caches of all classes, which
// takes ~2 ms on an iPhone. class_replaceMethod() only flushes those of the class and its subclasses.
function setImplementation(method: NativePointer, implementation: NativePointer, classHandle?: NativePointer): void {
  const { method_getName, method_getTypeEncoding, method_setImplementation } = ObjC.api;
  if (!classHandle) {
    method_setImplementation(method, implementation);
    return;
  }
  replaceMethod ??= new NativeFunction(Module.getGlobalExportByName("class_replaceMethod"), "pointer", ["pointer", "pointer", "pointer", "pointer"]);
  replaceMethod(classHandle, method_getName(method), implementation, method_getTypeEncoding(method));
}

// Swizzles via setImplementation(), deferring callback release until no call is in flight and none finished for idleMs.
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
      existing.maxFrames = mostStackFrames(existing.hooks);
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
      classHandle: hook.hook.classHandle,
      origImp,
      callback: undefined as unknown as NativeCallback<NativeCallbackReturnType, NativeCallbackArgumentType[]>,
      hooks: [hook],
      maxFrames: mostStackFrames([hook]),
      inFlight: 0,
      finished: 0,
    };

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
          return swizzled(this.context, this.returnAddress, selfArg as NativePointer, cmdArg as NativePointer, rawArgs);
        } finally {
          entry.inFlight--;
          entry.finished++;
        }
      },
      retFridaType,
      argFridaTypes,
    );

    // objc_msgSend() jumps to the callback, so the callback's return address is in the code that sent the message.
    function swizzled(ctx: CpuContext, returnAddress: NativePointer, self: NativePointer, _cmd: NativePointer, rawArgs: unknown[]): unknown {
      const activeHooks = entry.hooks;
      const tid = enterHookCode();
      if (tid === undefined) {
        return origFn(self, _cmd, ...rawArgs);
      }

      const calls: [SwizzledObjcHook<C>, C][] = [];
      try {
        let methodArgs: NativePointer[] | undefined;
        let frames: string[] | undefined;
        let skipped: UnsafeContext | undefined;

        for (let i = 0; i < activeHooks.length; i++) {
          const h = activeHooks[i];
          if (h.callerFilter && !h.callerFilter.matches(returnAddress)) {
            countFilteredCall(h.hook);
            continue;
          }
          if (methodArgs === undefined) {
            methodArgs = new Array(rawArgs.length);
            for (let j = 0; j < rawArgs.length; j++) {
              methodArgs[j] = rawToPointer(rawArgs[j] as NativePointer | number, slotTypes[j], structLayouts?.args[j]);
            }
          }
          let buildStackTrace = noStackTrace;
          if (h.needsStackTrace && h.maxStackFrames > 0) {
            buildStackTrace = () => {
              if (frames === undefined) {
                const unsafeContext = detectUnsafe(ctx);
                if (unsafeContext === "signal-stack" || unsafeContext === "low-stack") skipped = unsafeContext;
                frames = skipped === undefined ? swizzledStackFrames(entry.maxFrames) : [];
              }
              return { javaStackTrace: [], nativeStackTrace: frames.slice(0, h.maxStackFrames), ...(skipped && { skipped }) };
            };
          }
          const call = h.enterSwizzled(self, methodArgs, buildStackTrace);
          if (call !== undefined) calls.push([h, call]);
        }
        // After all hooks have read the arguments, so that each one records what the caller passed.
        for (let i = 0; i < calls.length; i++) {
          const [h, call] = calls[i];
          try {
            h.changeSwizzledArgs?.(rawArgs as (NativePointer | number)[], call);
          } catch (e) {
            logger.warn(`${describeObjcHook(h.hook)}: 'set' failed, the call runs unchanged: ${e}`);
          }
        }
      } finally {
        leaveHookCode(tid);
      }

      const retVal = origFn(self, _cmd, ...rawArgs);

      let changedReturn: NativePointer | number | undefined;
      if (calls.length > 0) {
        const leaveTid = enterHookCode();
        if (leaveTid !== undefined) {
          try {
            const retPtr = rawToPointer(retVal as NativePointer | number, retFridaType, structLayouts?.returns);
            for (let i = 0; i < calls.length; i++) {
              const [h, call] = calls[i];
              if (!entry.hooks.includes(h)) continue;
              h.leaveSwizzled(retPtr, call);
              try {
                // The caller gets the value of the last hook that sets it.
                changedReturn = h.changeSwizzledReturn?.(retVal as NativePointer | number, call) ?? changedReturn;
              } catch (e) {
                logger.warn(`${describeObjcHook(h.hook)}: 'set' of the return value failed, the caller gets the original: ${e}`);
              }
            }
          } finally {
            leaveHookCode(leaveTid);
          }
        }
      }
      return changedReturn ?? retVal;
    }

    setImplementation(methodHandle, entry.callback, hook.hook.classHandle);
    this.methods.set(key, entry);
  }

  remove(methodHandle: NativePointer, hook: SwizzledObjcHook<C>): void {
    const key = methodHandle.toString();
    const entry = this.methods.get(key);
    if (!entry) return;
    entry.hooks = entry.hooks.filter((other) => other !== hook);
    if (entry.hooks.length > 0) {
      entry.maxFrames = mostStackFrames(entry.hooks);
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
    setImplementation(entry.methodHandle, entry.origImp, entry.classHandle);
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
