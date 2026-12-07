import ObjC from "frida-objc-bridge";
import { bitsFromNumber } from "../../../native/hook/nativeFloatArgs";
import { NativeCallerFilter } from "../../../native/nativeCallerFilter";
import { swizzledCallerAndFrames } from "../../../native/nativeStackTrace";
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
};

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
  const mod = Process.findModuleByAddress(implementation.strip());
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
    };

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
          const needsCaller = activeHooks.some((h) => h.callerFilter !== undefined);
          let maxFrames = 0;
          for (const h of activeHooks) {
            if (h.needsStackTrace && h.maxStackFrames > maxFrames) maxFrames = h.maxStackFrames;
          }
          const callerInfo = needsCaller || maxFrames > 0 ? swizzledCallerAndFrames(maxFrames) : undefined;
          const methodArgs = rawArgs.map((arg, i) => rawToPointer(arg as NativePointer | number, slotTypes[i]));

          for (const h of activeHooks) {
            if (h.callerFilter && (!callerInfo?.returnAddress || !h.callerFilter.matches(callerInfo.returnAddress))) {
              countFilteredCall(h.hook);
              continue;
            }
            const stackTrace: HookStackTrace = h.needsStackTrace
              ? { javaStackTrace: [], nativeStackTrace: callerInfo?.frames.slice(0, h.maxStackFrames) ?? [] }
              : EMPTY_STACK_TRACE;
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
              for (const [h, call] of calls) {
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
    if (entry.hooks.length > 0) return;
    ObjC.api.method_setImplementation(entry.methodHandle, entry.origImp);
    this.methods.delete(key);
  }
}
