import type { AgentContext } from "../../../shared/hook/agentContext";
import type { FunctionHook } from "../../../gum/functionListeners";
import { FunctionListeners } from "../../../gum/functionListeners";
import { HookedCodeIndex, INTERCEPTOR_PATCH_BYTES } from "../../../gum/hookedCodeIndex";
import { NativeCallerFilter } from "../../../gum/nativeCallerFilter";
import { detectUnsafeContext } from "../../../gum/unsafeContext";
import type { Decoder } from "../../../shared/decoders/baseDecoder";
import type { Decodable, Param } from "../../../shared/decoders/decodable";
import type { DecodedArgs, DecodedValue } from "../../../shared/decoders/decodedValue";
import { countFilteredCall } from "../../../shared/hook/hook";
import { enterHookCode, leaveHookCode } from "../../../shared/hook/hookCodeGuard";
import type { SwiftHookDeclaration, SwiftParamDeclaration } from "../../../shared/hook/hookDeclaration";
import type { LaterHooks, ParamDecoder, Resolution } from "../../../shared/hook/hookManager";
import { HookManager } from "../../../shared/hook/hookManager";
import { setTimeoutOnJsThread } from "../../../shared/jsThread";
import { logger } from "../../../shared/logger";
import type { HookStackTrace, PlatformStackTrace } from "../../../shared/platformStackTrace";
import { EMPTY_STACK_TRACE, needsStackTrace } from "../../../shared/platformStackTrace";
import { addressHashCode, fromSource, plural } from "../../../shared/utils";
import { lookUpTypes } from "../../typeLookup";
import { isSwiftBridgeObject } from "../decoders/swiftBridging";
import { SwiftDecoderResolver } from "../decoders/swiftDecoderResolver";
import type { SwiftHookValue } from "../decoders/swiftDecoders";
import { unwrapInterceptorValue } from "../swiftBridgeWorkarounds";
import type { SwiftGenericShape } from "../swiftGenerics";
import {
  buildGenericSpecialization,
  mentionsGenericSwiftParam,
  readRuntimeTypeArguments,
  resolveSwiftGenericShape,
  substituteGenericSwiftParams,
} from "../swiftGenerics";
import type { SwiftMethodSignature } from "../swiftMethodDeclaration";
import {
  isInout,
  isMangledSwiftSymbol,
  matchesSwiftMethodDeclaration,
  matchesSwiftMethodName,
  parseSwiftMethodSignature,
  returnsVoid,
  withoutInout,
} from "../swiftMethodDeclaration";
import type { SwiftMethodDetails } from "../swiftMethodSymbols";
import {
  clearSymbolCaches,
  findMethodBySymbol,
  findTypeMethods,
  hasSwiftSymbols,
  mangledNameAt,
  releaseSymbolCaches,
  retainSymbolCaches,
} from "../swiftMethodSymbols";
import type { TypeEntry } from "../swiftRuntimeTypes";
import { findSwiftTypes } from "../swiftRuntimeTypes";
import { matchesSwiftType } from "../swiftTypeNames";
import type { SwiftHook } from "./swiftHook";
import { attachSwiftHook, describeSwiftHook, UNOBSERVABLE_RESULT } from "./swiftHook";
import { SwiftHookEvent } from "./swiftHookEvent";
import { warnSetNotSupported } from "../../../shared/hook/setValue";

const SWIFT_SELF_REGISTER = "x20";
const YIELD_AFTER_MS = 15;

function groupPriority(declarations: SwiftHookDeclaration[], indices: number[]): number {
  const { swiftType } = declarations[indices[0]];
  if (swiftType.includes("*")) return 2;
  if (indices.every((i) => isMangledSwiftSymbol(declarations[i].method))) return 0;
  return 1;
}

function paramMismatch(params: SwiftParamDeclaration[], signature: SwiftMethodSignature): string | undefined {
  if (params.length !== signature.argTypeNames.length) {
    return `${plural(params.length, "param")} declared, but the method takes ${signature.argTypeNames.length} (without self)`;
  }
  for (const [i, param] of params.entries()) {
    const symbolType = signature.argTypeNames[i];
    if (isInout(param.type) !== isInout(symbolType) || !matchesSwiftType(withoutInout(param.type), withoutInout(symbolType))) {
      return `param ${i + 1}${param.name ? ` '${param.name}'` : ""} is declared as '${param.type}', but the method takes '${symbolType}'`;
    }
  }
  return undefined;
}

function strippedReason(entries: TypeEntry[]): string {
  const stripped = new Set<string>();
  for (const entry of entries) {
    if (!hasSwiftSymbols(entry.module)) stripped.add(entry.module.name);
  }
  if (stripped.size === 0) return "";
  return `: ${[...stripped].join(", ")} has no Swift symbols, as a build for release strips them, so frooky finds no methods of its structs, enums and classes`;
}

let swiftAvailable: boolean | undefined;

async function ensureSwiftAvailable(): Promise<boolean> {
  if (swiftAvailable === undefined) {
    const { default: Swift } = await import("frida-swift-bridge");
    swiftAvailable = Swift.available;
  }
  return swiftAvailable;
}

type SwiftLeaveResult = { retval: unknown; error?: unknown };

type SpecializedSwiftCall = {
  swiftType: string;
  inArgDecoders: ParamDecoder<SwiftHookValue>[];
  outArgDecoders: ParamDecoder<SwiftHookValue>[];
  retTypeDecoder?: Decoder<SwiftHookValue>;
};

type InstalledSwiftHook = FunctionHook<unknown[], SwiftLeaveResult, SwiftHookCall> & {
  // Whether `enter` would drop the call because of its caller, without side effects.
  dropsCall(context: InvocationContext): boolean;
  hook: SwiftHook;
  target: string;
  inArgDecoders: ParamDecoder<SwiftHookValue>[];
  outArgDecoders: ParamDecoder<SwiftHookValue>[];
  retTypeDecoder?: Decoder<SwiftHookValue>;
  callerFilter?: NativeCallerFilter;
  specialize?: (context: InvocationContext) => SpecializedSwiftCall | undefined;
  allocatingHook?: InstalledSwiftHook;
  attachedPrimary?: boolean;
  attachedAllocating?: boolean;
};

function dropsCallForAll(hooks: readonly InstalledSwiftHook[], context: InvocationContext): boolean {
  for (let i = 0; i < hooks.length; i++) if (!hooks[i].dropsCall(context)) return false;
  for (let i = 0; i < hooks.length; i++) countFilteredCall(hooks[i].hook);
  return true;
}

function hookAddresses(hook: SwiftHook): NativePointer[] {
  return hook.allocatingAddress ? [hook.address, hook.allocatingAddress] : [hook.address];
}

function isClassInit(hook: SwiftHook): boolean {
  return hook.swiftKind === "class" && (hook.methodName === "init" || hook.methodName === "__allocating_init");
}

function returnedClassHashCode(raw: unknown, declaredType?: string): string | undefined {
  const unwrapped = declaredType ? unwrapInterceptorValue(raw, declaredType) : raw;
  if (isSwiftBridgeObject(unwrapped) && unwrapped.$kind === "object" && !unwrapped.$handle.isNull()) {
    return addressHashCode(unwrapped.$handle);
  }
  if (unwrapped instanceof NativePointer && !unwrapped.isNull()) {
    return addressHashCode(unwrapped);
  }
  return undefined;
}

type SwiftHookCall = {
  logTarget: string;
  swiftType: string;
  hashCode?: string;
  args: unknown[];
  argsIn: DecodedValue[];
  outArgDecoders: ParamDecoder<SwiftHookValue>[];
  retTypeDecoder?: Decoder<SwiftHookValue>;
  stackTrace: HookStackTrace;
  decodeMs: number;
};

function resolveConcreteDecoder(decodable: Decodable): Decoder<SwiftHookValue> {
  try {
    return SwiftDecoderResolver.resolveDecoder(decodable);
  } catch {
    return SwiftDecoderResolver.resolveDecoder({ ...decodable, settings: { ...decodable.settings, decoder: undefined } });
  }
}

function createGenericSpecializer(
  hook: SwiftHook,
  shape: SwiftGenericShape,
  inArgDecoders: ParamDecoder<SwiftHookValue>[],
  outArgDecoders: ParamDecoder<SwiftHookValue>[],
  retTypeDecoder?: Decoder<SwiftHookValue>,
): (context: InvocationContext) => SpecializedSwiftCall | undefined {
  const cache = new Map<string, SpecializedSwiftCall>();
  const specializeParamDecoders = (decoders: ParamDecoder<SwiftHookValue>[], typeMap: ReadonlyMap<string, string>) =>
    decoders.map((paramDecoder) => {
      const param = hook.params[paramDecoder.argIndex];
      if (!mentionsGenericSwiftParam(param.type)) return paramDecoder;
      const { direction: _direction, ...decodable } = param;
      return { ...paramDecoder, decoder: resolveConcreteDecoder({ ...decodable, type: substituteGenericSwiftParams(param.type, typeMap) }) };
    });

  return (context: InvocationContext) => {
    const typeArguments = readRuntimeTypeArguments(context);
    if (!typeArguments || typeArguments.length === 0) return undefined;
    const cacheKey = typeArguments.join("|");
    let specialized = cache.get(cacheKey);
    if (!specialized) {
      const built = buildGenericSpecialization(hook.swiftType, shape, typeArguments);
      if (!built) return undefined;
      specialized = {
        swiftType: built.swiftType,
        inArgDecoders: specializeParamDecoders(inArgDecoders, built.typeMap),
        outArgDecoders: specializeParamDecoders(outArgDecoders, built.typeMap),
        retTypeDecoder:
          hook.returns && mentionsGenericSwiftParam(hook.returns.type)
            ? resolveConcreteDecoder({ ...hook.returns, type: substituteGenericSwiftParams(hook.returns.type, built.typeMap) })
            : retTypeDecoder,
      };
      cache.set(cacheKey, specialized);
    }
    return specialized;
  };
}

function formatSwiftException(error: unknown): string {
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error) ?? String(error);
  } catch {
    return String(error);
  }
}

export class SwiftHookManager extends HookManager<SwiftHookDeclaration, SwiftHook, SwiftHookValue> {
  private readonly installedHooks = new Map<SwiftHook, InstalledSwiftHook>();
  private readonly failedHooks = new WeakSet<SwiftHook>();
  private readonly hookIndex = new HookedCodeIndex<SwiftHook>("swift");
  private readonly listeners = new FunctionListeners<unknown[], SwiftLeaveResult, InstalledSwiftHook>((address, callbacks, installedHook, hooks) =>
    attachSwiftHook(
      address,
      installedHook.hook.signature,
      {
        onEnter: callbacks.onEnter,
        onLeave: callbacks.onLeave
          ? function (retval, error) {
              callbacks.onLeave!.call(this, { retval, error });
            }
          : undefined,
      },
      { isGeneric: installedHook.specialize !== undefined, dropsCall: (context) => dropsCallForAll(hooks(), context) },
    ),
  );

  constructor(platformStackTrace: PlatformStackTrace, frookyAgent: AgentContext) {
    super(SwiftDecoderResolver, platformStackTrace, frookyAgent);
  }

  async resolveHooks(
    declarations: SwiftHookDeclaration[],
    source?: string,
    laterHooks?: LaterHooks<SwiftHook[]>,
  ): Promise<Resolution<SwiftHook[] | null>[]> {
    logger.info(
      `Resolving ${plural(declarations.length, "Swift hook")} in ${plural(new Set(declarations.map((h) => `${h.swiftKind} ${h.swiftType}`)).size, "type")}${fromSource(source)}`,
    );

    if (!(await ensureSwiftAvailable())) {
      logger.warn(`The Swift runtime isn't available: ${plural(declarations.length, "Swift hook")} not installed`);
      return declarations.map(() => null);
    }

    const indicesByType = new Map<string, number[]>();
    declarations.forEach((declaration, i) => {
      const key = `${declaration.swiftKind} ${declaration.swiftType}`;
      let list = indicesByType.get(key);
      if (!list) {
        list = [];
        indicesByType.set(key, list);
      }
      list.push(i);
    });

    const groups = [...indicesByType.values()].sort((a, b) => groupPriority(declarations, a) - groupPriority(declarations, b));
    const results: Resolution<SwiftHook[] | null>[] = new Array(declarations.length);
    retainSymbolCaches();
    try {
      let sliceStart = Date.now();
      let yieldedBeforeWildcards = false;
      for (let g = 0; g < groups.length; g++) {
        const indices = groups[g];
        const { swiftKind, swiftType } = declarations[indices[0]];
        if (laterHooks && !yieldedBeforeWildcards && swiftType.includes("*")) {
          yieldedBeforeWildcards = true;
          await new Promise<void>((resolve) => setTimeoutOnJsThread(resolve, 0));
          sliceStart = Date.now();
        }
        const resolutions = lookUpTypes<TypeEntry, SwiftHook>({
          indices,
          isPattern: swiftType.includes("*"),
          find: (addedModules) => {
            const found = findSwiftTypes(swiftKind, swiftType, addedModules);
            if (!addedModules && found.size === 0) {
              logger.warn(
                `No loaded Swift ${swiftKind} matches '${swiftType}'${fromSource(source)}: its hooks wait until a module that has it loads. Check its name if the app has loaded it already.`,
              );
            }
            return found;
          },
          hooksFor: (index, entries) => {
            const hooks = entries.flatMap((entry) => this.resolveMethods(entry, declarations[index]));
            if (hooks.length === 0) {
              const { method } = declarations[index];
              const reason = isMangledSwiftSymbol(method) ? ": the symbol isn't loaded or is no method of it" : strippedReason(entries);
              logger.warn(`No hookable method of Swift ${swiftKind} '${swiftType}' matches ${method}${reason}${fromSource(source)}`);
            }
            return hooks.length > 0 ? hooks : null;
          },
          install: (hooks) => this.registerHooks(hooks, source),
          laterHooks,
          // Release large framework symbol tables after late module loads.
          afterModuleLoad: clearSymbolCaches,
        });
        let installedInGroup = 0;
        indices.forEach((index, i) => {
          const resolution = resolutions[i];
          results[index] = resolution;
          if (laterHooks && Array.isArray(resolution) && laterHooks.wanted(index)) {
            installedInGroup += this.registerHooks(resolution, source);
          }
        });
        if (laterHooks && g + 1 < groups.length && (installedInGroup > 0 || Date.now() - sliceStart >= YIELD_AFTER_MS)) {
          await new Promise<void>((resolve) => setTimeoutOnJsThread(resolve, 0));
          sliceStart = Date.now();
        }
      }
    } finally {
      releaseSymbolCaches();
    }
    return results;
  }

  private candidateMethods(entry: TypeEntry, declaration: SwiftHookDeclaration): SwiftMethodDetails[] {
    if (isMangledSwiftSymbol(declaration.method)) {
      const method = findMethodBySymbol(entry.module, entry.qualifiedName, declaration.method);
      return method ? [method] : [];
    }
    return findTypeMethods(entry.module, entry.qualifiedName);
  }

  private resolveMethods(entry: TypeEntry, declaration: SwiftHookDeclaration): SwiftHook[] {
    const hooks: SwiftHook[] = [];
    const bySymbol = isMangledSwiftSymbol(declaration.method);
    const mismatches: string[] = [];
    for (const method of this.candidateMethods(entry, declaration)) {
      const signature = parseSwiftMethodSignature(method.name);
      if (!signature) {
        if (bySymbol || matchesSwiftMethodName(method.name, declaration.method)) {
          logger.warn(`Skipping '${method.name}': frooky can't parse its demangled symbol`);
        }
        continue;
      }
      if (!bySymbol && !matchesSwiftMethodDeclaration(signature, declaration.method)) continue;

      const mismatch = declaration.params && paramMismatch(declaration.params, signature);
      if (mismatch) {
        const declaredTypes = declaration.params!.map((param) => param.type).join(", ");
        mismatches.push(`Skipping '${method.name}' for the overload (${declaredTypes}): ${mismatch}`);
        continue;
      }
      hooks.push(this.swiftHook(entry, declaration, method, signature));
    }
    // Like in Java, a pattern only hooks the declared overload of the methods that have it.
    const log = declaration.method.includes("*") ? logger.debug : logger.warn;
    if (hooks.length === 0) mismatches.forEach((message) => log(message));
    return hooks;
  }

  private swiftHook(entry: TypeEntry, declaration: SwiftHookDeclaration, method: SwiftMethodDetails, signature: SwiftMethodSignature): SwiftHook {
    const typeName = entry.qualifiedName;
    const { decoderSettings } = declaration;
    const params: Param[] = signature.argTypeNames.map((argTypeName, i) => {
      const declared = declaration.params?.[i];
      const name = declared?.name ?? signature.argLabels[i];
      return {
        type: withoutInout(argTypeName),
        ...(name && { name }),
        direction: declared?.direction ?? (isInout(argTypeName) ? "inout" : "in"),
        declaringClass: typeName,
        settings: declared?.settings ?? decoderSettings,
      };
    });
    return {
      swiftType: typeName,
      swiftKind: declaration.swiftKind,
      methodName: signature.methodName,
      methodType: method.isStatic ? "static" : "instance",
      methodSymbol: method.name,
      mangledSymbol: method.mangledName ?? mangledNameAt(method.address),
      address: method.address,
      ...(method.allocatingAddress && { allocatingAddress: method.allocatingAddress }),
      argLabels: signature.argLabels,
      signature,
      params,
      ...(!returnsVoid(signature) && {
        returns: { type: signature.retTypeName, declaringClass: typeName, settings: declaration.returns ?? decoderSettings },
      }),
      ...(signature.throws && { throws: true }),
      ...(signature.isAsync && { isAsync: true }),
      hookSettings: declaration.hookSettings,
      decoderSettings,
    };
  }

  protected installHooks(hooks: SwiftHook[], source?: string): number {
    let countSuccessfulHooks = 0;
    for (const hook of hooks) {
      if (this.installedHooks.has(hook)) {
        countSuccessfulHooks++;
        continue;
      }
      if (this.failedHooks.has(hook)) continue;
      const target = describeSwiftHook(hook);
      try {
        this.install(hook, target);
      } catch (e) {
        this.failedHooks.add(hook);
        logger.warn(`Failed to hook ${target} (${hook.methodSymbol}): ${e}`);
        continue;
      }
      logger.info(`Hooked ${target}${fromSource(source)}`);
      countSuccessfulHooks++;
    }
    return countSuccessfulHooks;
  }

  unregisterHooks(hooks: SwiftHook[]): void {
    for (const hook of hooks) {
      this.failedHooks.delete(hook);
      const installedHook = this.installedHooks.get(hook);
      if (!installedHook) continue;
      if (installedHook.attachedPrimary) this.listeners.remove(hook.address, installedHook);
      if (hook.allocatingAddress && installedHook.allocatingHook && installedHook.attachedAllocating) {
        this.listeners.remove(hook.allocatingAddress, installedHook.allocatingHook);
      }
      installedHook.callerFilter?.dispose();
      this.installedHooks.delete(hook);
      this.hookIndex.delete(hook);
    }
  }

  override crashHookLookup(): HookedCodeIndex<SwiftHook> {
    return this.hookIndex;
  }

  protected targetOf(hook: SwiftHook): Record<string, unknown> {
    return SwiftHookEvent.targetOf(hook);
  }

  describeInstalledHook(hook: SwiftHook): string | undefined {
    return this.installedHooks.get(hook)?.target;
  }

  otherHooksOnSameFunction(hook: SwiftHook): SwiftHook[] {
    const others = new Set<SwiftHook>();
    for (const address of hookAddresses(hook)) {
      for (const installedHook of this.listeners.hooksAt(address)) {
        if (installedHook.hook !== hook) others.add(installedHook.hook);
      }
    }
    return [...others];
  }

  private install(hook: SwiftHook, target: string): void {
    warnSetNotSupported(target, "Swift", hook.params, hook.returns);
    const argDecoders = this.resolveArgDecoders(hook.params, hook.returns);
    const retTypeDecoder = hook.returns ? this.resolveRetTypeDecoder(hook.returns) : undefined;
    const genericShape = resolveSwiftGenericShape(hook.swiftType, hook.methodSymbol, hook.signature.argTypeNames, hook.signature.retTypeName);
    const { callerFilter } = hook.hookSettings;
    const installedHook = this.createCallbacks({
      hook,
      target,
      inArgDecoders: argDecoders.in,
      outArgDecoders: argDecoders.out,
      retTypeDecoder,
      callerFilter: callerFilter ? new NativeCallerFilter(callerFilter, target) : undefined,
      ...(genericShape && {
        specialize: createGenericSpecializer(hook, genericShape, argDecoders.in, argDecoders.out, retTypeDecoder),
      }),
    });
    const codeSigningRequired = Process.codeSigningPolicy === "required";
    let primaryError: unknown;
    try {
      this.listeners.add(hook.address, installedHook);
      installedHook.attachedPrimary = true;
    } catch (e) {
      primaryError = e;
      if (!hook.allocatingAddress || !installedHook.allocatingHook || !codeSigningRequired) {
        installedHook.callerFilter?.dispose();
        throw e;
      }
    }
    if (hook.allocatingAddress && installedHook.allocatingHook) {
      try {
        this.listeners.add(hook.allocatingAddress, installedHook.allocatingHook);
        installedHook.attachedAllocating = true;
      } catch (e) {
        if (!installedHook.attachedPrimary || !codeSigningRequired) {
          if (installedHook.attachedPrimary) this.listeners.remove(hook.address, installedHook);
          installedHook.callerFilter?.dispose();
          throw primaryError ?? e;
        }
      }
    }
    const attachedAddresses = [
      ...(installedHook.attachedPrimary ? [hook.address] : []),
      ...(installedHook.attachedAllocating && hook.allocatingAddress ? [hook.allocatingAddress] : []),
    ];
    this.installedHooks.set(hook, installedHook);
    this.hookIndex.add(hook, {
      description: target,
      address: attachedAddresses[0] ?? hook.address,
      ranges: attachedAddresses.map((address) => ({ start: address, size: INTERCEPTOR_PATCH_BYTES })),
    });
    if (installedHook.callerFilter) {
      installedHook.callerFilter.report();
      logger.debug(`Caller filter on ${target}: checked in JS, via Swift.Interceptor`);
    }
  }

  private createCallbacks(installedHook: Omit<InstalledSwiftHook, "enter" | "leave" | "dropsCall" | "allocatingHook">): InstalledSwiftHook {
    const hookManager = this;
    const { hook, target } = installedHook;
    const recordsStackTrace = needsStackTrace(hook.hookSettings);
    const classInit = isClassInit(hook);
    let warnedAboutResult = false;
    const recordsOnLeave =
      hook.isAsync === true || hook.returns !== undefined || hook.throws === true || installedHook.outArgDecoders.length > 0 || classInit;
    // Release callers invoke `init` directly while unoptimized/vtable callers invoke `__allocating_init`, which may
    // either inline `init` or delegate to it; suppress the delegated `init` entry on the same thread.
    const pendingInnerInit = hook.allocatingAddress ? new Set<number>() : undefined;

    const buildHooks = (isAllocatingEntry: boolean): Pick<InstalledSwiftHook, "enter" | "leave" | "dropsCall"> => {
      const isFiltered = ({ returnAddress }: InvocationContext) =>
        installedHook.callerFilter !== undefined && !installedHook.callerFilter.matches(returnAddress);
      // `enter` has to see an `init` that `__allocating_init` called, whoever its caller is.
      const dropsCall = (context: InvocationContext) => isFiltered(context) && (isAllocatingEntry || !pendingInnerInit?.has(context.threadId));

      const enter = (context: InvocationContext, args: unknown[]): SwiftHookCall | undefined => {
        if (!isAllocatingEntry && pendingInnerInit?.delete(context.threadId)) return undefined;
        if (isFiltered(context)) {
          countFilteredCall(hook);
          return undefined;
        }
        const tid = enterHookCode();
        if (tid === undefined) return undefined;
        try {
          // Class instance methods pass the instance reference in x20 on arm64; class initializers derive hashCode from the returned instance.
          const registers = context.context as unknown as Record<string, NativePointer | undefined>;
          const self = hook.swiftKind === "class" && hook.methodType === "instance" && !classInit ? registers[SWIFT_SELF_REGISTER] : undefined;
          const logTarget = hookManager.callLogTarget(target);
          const decodeStart = Date.now();
          const specialized = installedHook.specialize?.(context);
          const inArgDecoders = specialized ? specialized.inArgDecoders : installedHook.inArgDecoders;
          const argsIn = inArgDecoders.length > 0 ? hookManager.decodeArgs(args, inArgDecoders, logTarget) : [];
          const decodeMs = Date.now() - decodeStart;
          const stackTrace = recordsStackTrace
            ? hookManager.stackTrace.build(hook.hookSettings, {
                ctx: context.context,
                unsafeContext: detectUnsafeContext(context.context),
                filterCallers: false,
              })
            : EMPTY_STACK_TRACE;
          const call: SwiftHookCall = {
            logTarget,
            swiftType: specialized?.swiftType ?? hook.swiftType,
            hashCode: self && !self.isNull() ? addressHashCode(self) : undefined,
            args,
            argsIn,
            outArgDecoders: specialized ? specialized.outArgDecoders : installedHook.outArgDecoders,
            retTypeDecoder: specialized ? specialized.retTypeDecoder : installedHook.retTypeDecoder,
            stackTrace,
            decodeMs,
          };
          if (recordsOnLeave) {
            if (isAllocatingEntry) pendingInnerInit!.add(context.threadId);
            return call;
          }
          hookManager.leave(installedHook, call, undefined, false);
        } catch (e) {
          hookManager.reportHookError(hook, e, `Decoder error during 'onEnter' argument decoding of ${target}`);
        } finally {
          leaveHookCode(tid);
        }
        return undefined;
      };

      const leave = (context: InvocationContext, { retval, error }: SwiftLeaveResult, call: SwiftHookCall) => {
        if (isAllocatingEntry) pendingInnerInit!.delete(context.threadId);
        const tid = enterHookCode();
        if (tid === undefined) return;
        try {
          if (retval === UNOBSERVABLE_RESULT) {
            if (!warnedAboutResult) {
              warnedAboutResult = true;
              logger.warn(
                `Calls of ${target} are recorded without their result if code awaits them that wasn't prepared with gum-graft, e.g. a library of iOS`,
              );
            }
            hookManager.leave(installedHook, { ...call, outArgDecoders: [] }, undefined, false);
            return;
          }
          if (error !== undefined) {
            hookManager.leave(installedHook, call, undefined, false, formatSwiftException(error));
            return;
          }
          hookManager.leave(installedHook, call, retval, hook.returns !== undefined);
        } finally {
          leaveHookCode(tid);
        }
      };

      return { dropsCall, enter, ...(recordsOnLeave && { leave }) };
    };

    const primary = buildHooks(false);
    const allocatingHook: InstalledSwiftHook | undefined = hook.allocatingAddress ? { ...installedHook, ...buildHooks(true) } : undefined;
    return { ...installedHook, ...primary, ...(allocatingHook && { allocatingHook }) };
  }

  private leave(
    installedHook: Omit<InstalledSwiftHook, "enter" | "leave" | "dropsCall">,
    call: SwiftHookCall,
    returnValue: SwiftHookValue,
    hasReturnValue: boolean,
    exception?: string,
  ): void {
    const { hook, target } = installedHook;
    const { outArgDecoders, retTypeDecoder } = call;
    const decodeStart = Date.now();
    let decodedRetValue: DecodedValue | undefined;
    if (retTypeDecoder && hasReturnValue) {
      try {
        decodedRetValue = this.decodeValue(retTypeDecoder, returnValue, this.returnValueTarget(call.logTarget));
      } catch (e) {
        logger.error(`Decoder error during return value decoding of ${target}: ${e}`);
        return;
      }
    }
    const decodedArgs: DecodedArgs = { in: call.argsIn, out: [] };
    if (outArgDecoders.length > 0) {
      try {
        decodedArgs.out = this.decodeArgs(call.args, outArgDecoders, call.logTarget, decodedRetValue);
      } catch (e) {
        this.reportHookError(hook, e, `Decoder error during 'onLeave' argument decoding of ${target}`);
        return;
      }
    }
    const hashCode =
      call.hashCode ?? (exception === undefined && isClassInit(hook) ? returnedClassHashCode(returnValue, retTypeDecoder?.declaredType) : undefined);
    const event = new SwiftHookEvent(hook, call.swiftType, hashCode, decodedArgs, decodedRetValue, call.stackTrace, exception);
    this.frookyAgent.addEventToLog(event, hook, call.decodeMs + Date.now() - decodeStart);
  }
}
