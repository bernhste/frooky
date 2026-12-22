import ObjC from "frida-objc-bridge";
import type { SwiftInvocationContext } from "frida-swift-bridge";
import Swift, { SwiftError } from "frida-swift-bridge";
import type { Param } from "../../../shared/decoders/decodable";
import type { Hook, MethodType } from "../../../shared/hook/hook";
import type { SwiftTypeKind } from "../../../shared/hook/hookDeclaration";
import {
  attachAsyncWithoutNewCode,
  attachToDispatchThunk,
  attachToPlainFunction,
  attachWithImportedCFallback,
  attachWithoutDroppedCalls,
  isUnresolvedImportedCType,
} from "../swiftBridgeWorkarounds";
import type { SwiftMethodSignature } from "../swiftMethodDeclaration";
import { seedFrozenSdkTypes } from "../swiftRuntimeTypes";

export interface SwiftHook extends Hook {
  swiftType: string;
  swiftKind: SwiftTypeKind;
  methodName: string;
  methodType: MethodType;
  methodSymbol: string;
  // Without the Mach-O '_' prefix.
  mangledSymbol?: string;
  address: NativePointer;
  allocatingAddress?: NativePointer;
  argLabels: string[];
  signature: SwiftMethodSignature;
  params: Param[];
  throws?: boolean;
  isAsync?: boolean;
}

export function formatSwiftMethodSelector(methodName: string, argLabels: readonly string[]): string {
  const labels = argLabels.map((label) => `${label || "_"}:`).join("");
  return `${methodName}(${labels})`;
}

export function describeSwiftHook(hook: SwiftHook): string {
  return `${hook.swiftType}.${formatSwiftMethodSelector(hook.methodName, hook.argLabels)}`;
}

export type SwiftAttachCallbacks = {
  onEnter?: (this: InvocationContext, args: unknown[]) => void;
  onLeave?: (this: InvocationContext, retval: unknown, error?: unknown) => void;
};

// The bridge gives an Objective-C error as a bare pointer; on Darwin every untyped Swift error bridges to `NSError`.
// It is in x21 when a function returns, and in x20 when an async one completes.
function describeThrownError(context: InvocationContext, error: unknown, register: "x20" | "x21"): unknown {
  const thrown = (context.context as unknown as Record<string, NativePointer | undefined>)[register];
  if (thrown && !thrown.isNull()) {
    try {
      return ObjC.available ? String(new ObjC.Object(thrown)) : thrown.toString();
    } catch {
      return thrown.toString();
    }
  }
  return error instanceof SwiftError ? String(error.value ?? error.message) : error;
}

// `onLeave` gets it instead of the return value if frooky can't see the call complete.
export const UNOBSERVABLE_RESULT = Symbol("unobservable result");

// `attachAsync()` calls `onComplete` with a new `this`, so a call's state is kept under its async context, which
// `onEnter` gets as an argument and `onComplete` finds in x22.
function attachAsyncSwiftHook(
  address: NativePointer,
  signature: SwiftMethodSignature,
  callbacks: SwiftAttachCallbacks,
  arm?: (asyncContext: NativePointer, isRecorded: boolean, onUnobservable: () => void) => void,
): InvocationListener {
  const pendingByAsyncCtx = new Map<string, Record<string, unknown>>();
  return Swift.Interceptor.attachAsync(address, {
    onEnter: callbacks.onEnter
      ? function (this: SwiftInvocationContext, args: unknown[], asyncCtx: NativePointer) {
          const source = this as SwiftInvocationContext & { generics?: readonly { handle: NativePointer }[] };
          const state: Record<string, unknown> = {
            context: this.context,
            returnAddress: this.returnAddress,
            threadId: this.threadId,
            generics: source.generics,
          };
          Object.defineProperty(state, "typeArguments", {
            configurable: true,
            get: () => source.typeArguments,
          });
          callbacks.onEnter!.call(state as unknown as InvocationContext, args);
          if (callbacks.onLeave && state.hookCalls !== undefined) {
            pendingByAsyncCtx.set(asyncCtx.toString(), state);
          }
          arm?.(asyncCtx, state.hookCalls !== undefined, () => {
            pendingByAsyncCtx.delete(asyncCtx.toString());
            callbacks.onLeave?.call(state as unknown as InvocationContext, UNOBSERVABLE_RESULT);
          });
        }
      : undefined,
    onComplete: callbacks.onLeave
      ? function (retval: unknown, error?: unknown) {
          const asyncCtx = ((this.context as unknown as Record<string, NativePointer>).x22 ?? NULL).toString();
          const state = pendingByAsyncCtx.get(asyncCtx);
          if (!state) return;
          pendingByAsyncCtx.delete(asyncCtx);
          state.context = this.context;
          const context = state as unknown as InvocationContext;
          const isUntypedError = error !== undefined && !signature.throwsTypedError;
          callbacks.onLeave!.call(context, retval, isUntypedError ? describeThrownError(context, error, "x20") : error);
        }
      : undefined,
  });
}

// `dropsCall` is asked before the arguments of a call are decoded; the callbacks don't get the calls it drops.
export function attachSwiftHook(
  address: NativePointer,
  signature: SwiftMethodSignature,
  callbacks: SwiftAttachCallbacks,
  { isGeneric, dropsCall }: { isGeneric: boolean; dropsCall: (context: InvocationContext) => boolean },
): InvocationListener {
  seedFrozenSdkTypes();
  return attachWithoutDroppedCalls(dropsCall, () => attachToFunction(address, signature, callbacks, isGeneric));
}

function attachToFunction(
  address: NativePointer,
  signature: SwiftMethodSignature,
  callbacks: SwiftAttachCallbacks,
  isGeneric: boolean,
): InvocationListener {
  if (signature.isAsync) {
    if (Process.codeSigningPolicy === "optional") return attachAsyncSwiftHook(address, signature, callbacks);
    return attachAsyncWithoutNewCode((arm) => attachAsyncSwiftHook(address, signature, callbacks, arm));
  }

  const syncCallbacks: SwiftAttachCallbacks = {
    onEnter: callbacks.onEnter,
    onLeave: callbacks.onLeave
      ? function (retval, error) {
          if (error !== undefined) {
            callbacks.onLeave!.call(this, null, describeThrownError(this, error, "x21"));
            return;
          }
          callbacks.onLeave!.call(this, retval);
        }
      : undefined,
  };
  // Only the bridge reads the type arguments of a generic function.
  const plainListener = isGeneric ? undefined : attachToPlainFunction(address, signature, syncCallbacks);
  if (plainListener) return plainListener;
  try {
    return attachToDispatchThunk(address, () => Swift.Interceptor.attach(address, syncCallbacks));
  } catch (e) {
    if (isUnresolvedImportedCType(e)) return attachWithImportedCFallback(address, signature, syncCallbacks);
    throw e;
  }
}
