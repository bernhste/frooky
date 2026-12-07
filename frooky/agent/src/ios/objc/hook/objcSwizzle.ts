import ObjC from "frida-objc-bridge";
import { findCachedModuleByAddress } from "../../../native/cachedModuleMap";
import { bitsFromNumber } from "../../../native/hook/nativeFloatArgs";
import { NativeCallerFilter } from "../../../native/nativeCallerFilter";
import { swizzledCaller, symbolizeSwizzledFrames } from "../../../native/nativeStackTrace";
import { countFilteredCall } from "../../../shared/hook/hook";
import { enterHookCode, leaveHookCode } from "../../../shared/hook/hookCodeGuard";
import { EMPTY_STACK_TRACE, HookStackTrace } from "../../../shared/platformStackTrace";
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

type SwizzledMethod<C> = {
  methodHandle: NativePointer;
  origImp: NativePointer;
  // kept alive for the lifetime of the swizzle so Frida doesn't GC the callback
  callback: NativeCallback<NativeCallbackReturnType, NativeCallbackArgumentType[]>;
  hooks: readonly SwizzledObjcHook<C>[];
  needsCaller: boolean;
  maxFrames: number;
};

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

function toReturnType(type: string | undefined): NativeFunctionReturnType {
  if (!type || type === "void") return "void";
  return toCallbackType(argSlotType(type));
}

function rawToPointer(value: NativePointer | number, fridaType: NativeCallbackArgumentType | NativeFunctionReturnType): NativePointer {
  if (fridaType === "void") return ptr(0);
  if (typeof value === "number") return bitsFromNumber(value, fridaType === "float" ? 4 : 8);
  return value;
}

// System framework IMPs live in the dyld shared cache, where Frida Gadget on non-jailbroken iOS cannot patch code
// in-place with Interceptor.attach. Swizzling the Method's IMP in writable ObjC runtime metadata works there.
export function shouldSwizzleObjcMethod(implementation: NativePointer, paramTypes: string[], returnType?: string): boolean {
  if (paramTypes.some((t) => objcValueKind(t).kind === "unsupported")) return false;
  if (returnType && objcValueKind(returnType).kind === "unsupported") return false;
  const mod = findCachedModuleByAddress(implementation.strip());
  return mod !== null && (mod.path.includes("/System/Library/") || mod.path.includes("/usr/lib/"));
}

// Manages Objective-C IMP swizzles via method_setImplementation, one NativeCallback per swizzled Method.
export class ObjcSwizzler<C = unknown> {
  private readonly methods = new Map<string, SwizzledMethod<C>>();

  hooksAt(methodHandle: NativePointer): readonly SwizzledObjcHook<C>[] {
    return this.methods.get(methodHandle.toString())?.hooks ?? [];
  }

  add(methodHandle: NativePointer, origImp: NativePointer, paramTypes: string[], returnType: string | undefined, hook: SwizzledObjcHook<C>): void {
    const key = methodHandle.toString();
    const existing = this.methods.get(key);
    if (existing) {
      existing.hooks = [...existing.hooks, hook];
      updateSwizzledFlags(existing);
      return;
    }

    const slotTypes = paramTypes.map((t) => toCallbackType(argSlotType(t)));
    const argFridaTypes: NativeCallbackArgumentType[] = ["pointer", "pointer", ...slotTypes];
    const retFridaType = toReturnType(returnType);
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
    };
    updateSwizzledFlags(entry);

    const NativeCbCtor = NativeCallback as unknown as new (
      fn: (...args: unknown[]) => unknown,
      ret: NativeFunctionReturnType,
      args: NativeCallbackArgumentType[],
    ) => NativeCallback<NativeCallbackReturnType, NativeCallbackArgumentType[]>;

    entry.callback = new NativeCbCtor(
      (selfArg: unknown, cmdArg: unknown, ...rawArgs: unknown[]) => {
        const self = selfArg as NativePointer;
        const _cmd = cmdArg as NativePointer;
        const activeHooks = entry.hooks;
        const tid = enterHookCode();
        if (tid === undefined) {
          return origFn(self, _cmd, ...rawArgs);
        }

        const calls: [SwizzledObjcHook<C>, C][] = [];
        try {
          const backtrace = entry.needsCaller || entry.maxFrames > 0 ? swizzledCaller(entry.maxFrames) : undefined;
          let methodArgs: NativePointer[] | undefined;
          let symbolizedFrames: string[] | undefined;

          for (let i = 0; i < activeHooks.length; i++) {
            const h = activeHooks[i];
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
            if (h.needsStackTrace && backtrace) {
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
      },
      retFridaType,
      argFridaTypes,
    );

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
    ObjC.api.method_setImplementation(entry.methodHandle, entry.origImp);
    this.methods.delete(key);
  }
}
