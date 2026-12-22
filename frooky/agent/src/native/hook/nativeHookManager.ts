import type { AgentContext } from "../../shared/hook/agentContext";
import type { FunctionHook, NativeFiltering } from "../../gum/functionListeners";
import { FunctionListeners } from "../../gum/functionListeners";
import { HookedCodeIndex, INTERCEPTOR_PATCH_BYTES } from "../../gum/hookedCodeIndex";
import { moduleRegistry } from "../../gum/moduleRegistry";
import { NativeCallerFilter, onlyMatchingCallers } from "../../gum/nativeCallerFilter";
import { compileFilteredListener } from "../../gum/nativeFilteredListener";
import type { NativeArgSlot } from "../../gum/nativeFloatArgs";
import {
  areFridaArgs,
  collectArgs,
  fridaArgCount,
  planArgSlots,
  planFloatRetTypeSlot,
  readFloatArgBits,
  usesSeparateFloatRegisterFile,
  writeArgSlot,
  writeFloatRegister,
} from "../../gum/nativeFloatArgs";
import { detectUnsafeContext } from "../../gum/unsafeContext";
import type { Decoder } from "../../shared/decoders/baseDecoder";
import type { DecodedArgs, DecodedReturnValue, DecodedValue } from "../../shared/decoders/decodedValue";
import { guardHookCode } from "../../shared/hook/hookCodeGuard";
import type { NativeHookDeclaration, NativeSymbolHookDeclaration } from "../../shared/hook/hookDeclaration";
import type { LaterHooks, ParamDecoder, Resolution, Waiting } from "../../shared/hook/hookManager";
import { HookManager } from "../../shared/hook/hookManager";
import { cancelWhenAllRemoved } from "../../shared/hook/watchLookup";
import { describeNativeTarget } from "../../shared/inputParsing/inputNativeHookCollection";
import { logger } from "../../shared/logger";
import type { HookStackTrace, PlatformStackTrace } from "../../shared/platformStackTrace";
import { EMPTY_STACK_TRACE, needsStackTrace } from "../../shared/platformStackTrace";
import { addressHashCode, fromSource, plural } from "../../shared/utils";
import type { NamePattern } from "../../shared/namePattern";
import { compileNamePattern } from "../../shared/namePattern";
import type { DecoderResolver } from "../../shared/decoders/decoderResolver";
import { NativeDecoderResolver } from "../decoders/nativeDecoderResolver";
import { errnoReader } from "../decoders/nativeErrno";
import { cTypeOf } from "../decoders/nativeFridaType";
import type { KnownDeclaration, KnownLibrary } from "../knownFunctions";
import { describeKnownFunction, knownDeclaration } from "../knownFunctions";
import { NativeModuleWatcher } from "../nativeModuleWatcher";
import { resolveNamedTypes } from "../nativeTypes";
import type { ModuleExports } from "./nativeAddressResolver";
import { loadedModuleFunctions, moduleExports, resolveNativeHook, resolveNativeHookInMatchingModule } from "./nativeAddressResolver";
import type { NativeHook } from "./nativeHook";
import { NativeHookEvent } from "./nativeHookEvent";
import type { JavaReferenceBuilder } from "./nativeSetValue";
import type { ValueChanges } from "./nativeValueChanges";
import { applyWrites, planValueChanges } from "./nativeValueChanges";

type ModulePatternHook = {
  index: number;
  declaration: NativeSymbolHookDeclaration;
  pattern: NamePattern;
  found: boolean;
  settled: boolean;
  settle: (hooks: NativeHook[]) => void;
  firstHooks: Promise<NativeHook[]>;
  stopped: boolean;
};

type NativeHookCall = {
  logTarget: string;
  argsIn: DecodedValue[];
  // Snapshot for `out` params because InvocationArguments is only valid during onEnter.
  savedArgs?: NativePointer[];
  stackTrace: HookStackTrace;
  decodeMs: number;
  // Only of a hook that sets a value after the call: what the function itself returned and wrote.
  result?: { args: DecodedArgs; returnValue?: DecodedReturnValue };
};

// What a call of a hook does, worked out once when it's installed.
type NativeCallPlan = {
  hook: NativeHook;
  target: string;
  hashCode: string;
  argDecoders: { in: ParamDecoder<NativePointer>[]; out: ParamDecoder<NativePointer>[] };
  retTypeDecoder?: Decoder<NativePointer>;
  voidReturnValue?: DecodedReturnValue;
  readErrno?: ReturnType<typeof errnoReader>;
  argSlots: NativeArgSlot[];
  takesFridaArgs: boolean;
  floatRetSlot: ReturnType<typeof planFloatRetTypeSlot>;
  changes: ValueChanges;
  changesArgs: boolean;
  changesResult: boolean;
  needsArgs: boolean;
  recordsOnLeave: boolean;
  recordsStackTrace: boolean;
};

type InstalledNativeHook = FunctionHook<InvocationArguments, InvocationReturnValue, NativeHookCall> & {
  hook: NativeHook;
  target: string;
  callerFilter?: NativeCallerFilter;
  argCount: number;
  readsFpRegisters: boolean;
};

const NATIVE_FILTERING: NativeFiltering<InstalledNativeHook> = {
  jsListenerReason: (installedHook) => (installedHook.hook.hookSettings.nativeStackTrace ? "a hook records native stack traces" : undefined),
  argCount: (installedHook) => installedHook.argCount,
  readsRegisters: (installedHook) => installedHook.readsFpRegisters,
  statsHook: (installedHook) => installedHook.hook,
  describe: (installedHook) => installedHook.target,
};

export type NativeHookManagerOptions = {
  knownLibraries?: readonly KnownLibrary[];
  decoderResolver?: DecoderResolver<NativePointer>;
  // Only on Android, for `set` on a `jstring` or `jbyteArray`.
  buildJavaReference?: JavaReferenceBuilder;
};

function copyArgs(args: InvocationArguments, count: number): NativePointer[] {
  const copy: NativePointer[] = new Array(count);
  for (let i = 0; i < count; i++) copy[i] = args[i];
  return copy;
}

export class NativeHookManager extends HookManager<NativeHookDeclaration, NativeHook, NativePointer> {
  public readonly hookIndex = new HookedCodeIndex<NativeHook>("native");
  private readonly installedHooks = new Map<NativeHook, InstalledNativeHook>();
  private readonly failedHooks = new WeakSet<NativeHook>();
  private readonly moduleWatcher = new NativeModuleWatcher();
  private readonly listeners = new FunctionListeners<InvocationArguments, InvocationReturnValue, InstalledNativeHook>(
    (address, callbacks) => Interceptor.attach(address, callbacks),
    NATIVE_FILTERING,
    (address) => this.moduleWatcher.beforePatch(address),
  );

  private readonly knownLibraries: readonly KnownLibrary[];
  private readonly buildJavaReference?: JavaReferenceBuilder;

  constructor(platformStackTrace: PlatformStackTrace, frookyAgent: AgentContext, options: NativeHookManagerOptions = {}) {
    super(resolveNamedTypes(options.decoderResolver ?? NativeDecoderResolver), platformStackTrace, frookyAgent);
    this.knownLibraries = options.knownLibraries ?? [];
    this.buildJavaReference = options.buildJavaReference;
  }

  // Defers installation until targetReady for startup stability unless `installEarly: true` is set.
  public async resolveHooks(
    declarations: NativeHookDeclaration[],
    source?: string,
    laterHooks?: LaterHooks<NativeHook[]>,
  ): Promise<Resolution<NativeHook[] | null>[]> {
    logger.info(
      `Resolving ${plural(declarations.length, "native hook")} in ${plural(new Set(declarations.map((h) => h.module)).size, "module")}${fromSource(source)}`,
    );
    const earlyCount = declarations.filter((declaration) => declaration.hookSettings.installEarly).length;
    if (earlyCount > 0 && !this.frookyAgent.isTargetReady) {
      logger.info(`Early hooking: installing ${plural(earlyCount, "native hook")} with 'installEarly: true' before targetReady${fromSource(source)}`);
    }

    const hookIndicesByModule = new Map<string, number[]>();
    const patternIndices: number[] = [];
    declarations.forEach((declaration, i) => {
      if (declaration.module.includes("*")) patternIndices.push(i);
      else hookIndicesByModule.set(declaration.module, [...(hookIndicesByModule.get(declaration.module) ?? []), i]);
    });

    const results: Resolution<NativeHook[] | null>[] = new Array(declarations.length);
    if (patternIndices.length > 0) this.resolveModulePatterns(declarations, patternIndices, results, source, laterHooks);
    if (hookIndicesByModule.size > 0) moduleRegistry.ensureObserved();
    for (const [moduleName, hookIndices] of hookIndicesByModule) {
      const loadedModule = Process.findModuleByName(moduleName);
      if (loadedModule) {
        logger.debug(`Module '${moduleName}' already loaded.`);
        const exports = moduleExports(loadedModule, true);
        for (const i of hookIndices) results[i] = this.resolveInLoadedModule(declarations[i], loadedModule, exports);
        continue;
      }
      let loaded = false;
      const { loaded: moduleHooks, cancel } = this.moduleWatcher.whenLoaded(moduleName, (module) => {
        loaded = true;
        const exports = moduleExports(module, false);
        const moduleResults = hookIndices.map((i) =>
          laterHooks && !laterHooks.wanted(i) ? null : this.installWhileLoading(declarations[i], module, exports, source),
        );
        this.warnAboutUnhookedLoad(module, moduleResults.filter((result) => result instanceof Promise).length, source);
        return moduleResults;
      });
      cancelWhenAllRemoved(hookIndices, laterHooks, cancel);
      hookIndices.forEach((hookIndex, j) => {
        const hooks = moduleHooks.then((moduleResults) => moduleResults[j]);
        results[hookIndex] = this.targetReady().then<NativeHook[] | null | Waiting<NativeHook[] | null>>(() => (loaded ? hooks : { waiting: hooks }));
      });
    }
    return results;
  }

  private resolveModulePatterns(
    declarations: NativeHookDeclaration[],
    indices: number[],
    results: Resolution<NativeHook[] | null>[],
    source?: string,
    laterHooks?: LaterHooks<NativeHook[]>,
  ): void {
    const patternHooks: ModulePatternHook[] = [];
    for (const index of indices) {
      const declaration = declarations[index];
      if (declaration.symbol === undefined) {
        results[index] = null;
        continue;
      }
      let settle: (hooks: NativeHook[]) => void = () => {};
      const firstHooks = new Promise<NativeHook[]>((resolve) => (settle = resolve));
      patternHooks.push({
        index,
        declaration,
        pattern: compileNamePattern(declaration.module),
        found: false,
        settled: false,
        settle,
        firstHooks,
        stopped: false,
      });
    }
    const matching = (module: Module) => patternHooks.filter((patternHook) => !patternHook.stopped && patternHook.pattern.test(module.name));

    const loadedHooks = new Map<ModulePatternHook, NativeHook[]>();
    const addLoadedHooks = (patternHook: ModulePatternHook, hooks: NativeHook[]) => {
      if (hooks.length > 0) loadedHooks.set(patternHook, [...(loadedHooks.get(patternHook) ?? []), ...hooks]);
    };
    const searchedPerModule: ModulePatternHook[] = [];
    for (const patternHook of patternHooks) {
      const { module, symbol } = patternHook.declaration;
      const found = loadedModuleFunctions(module, symbol);
      if (!found) searchedPerModule.push(patternHook);
      for (const [loadedModule, functions] of found ?? []) {
        const exports = { ...moduleExports(loadedModule, true), functions: () => functions };
        addLoadedHooks(patternHook, resolveNativeHookInMatchingModule(patternHook.declaration, loadedModule, exports));
      }
    }
    for (const module of searchedPerModule.length > 0 ? moduleRegistry.modules() : []) {
      const matches = searchedPerModule.filter((patternHook) => patternHook.pattern.test(module.name));
      if (matches.length === 0) continue;
      const exports = moduleExports(module, true);
      for (const patternHook of matches) addLoadedHooks(patternHook, resolveNativeHookInMatchingModule(patternHook.declaration, module, exports));
    }
    for (const patternHook of patternHooks) {
      const hooks = loadedHooks.get(patternHook);
      if (hooks) {
        logger.debug(`${plural(hooks.length, "function")} in loaded modules matching '${patternHook.declaration.module}' resolved.`);
        patternHook.found = patternHook.settled = true;
        patternHook.stopped = !laterHooks;
        results[patternHook.index] =
          patternHook.declaration.hookSettings.installEarly || this.frookyAgent.isTargetReady ? hooks : this.targetReady().then(() => hooks);
      } else {
        results[patternHook.index] = this.targetReady().then<NativeHook[] | Waiting<NativeHook[]>>(() =>
          patternHook.found ? patternHook.firstHooks : { waiting: patternHook.firstHooks },
        );
      }
    }

    if (patternHooks.every((patternHook) => patternHook.stopped)) return;

    let stop: () => void = () => {};
    const stopPattern = (patternHook: ModulePatternHook) => {
      patternHook.stopped = true;
      if (patternHooks.every((other) => other.stopped)) stop();
    };
    stop = this.moduleWatcher.whenEachLoaded(
      (module) => matching(module).length > 0,
      (module) => {
        const exports = moduleExports(module, false);
        let waitingForTargetReady = 0;
        for (const patternHook of matching(module)) {
          if (laterHooks && !laterHooks.wanted(patternHook.index)) {
            stopPattern(patternHook);
            continue;
          }
          const hooks = resolveNativeHookInMatchingModule(patternHook.declaration, module, exports);
          if (hooks.length === 0) continue;
          logger.debug(`Module '${module.name}' matches '${patternHook.declaration.module}': ${plural(hooks.length, "function")} to hook.`);
          patternHook.found = true;
          patternHook.stopped = !laterHooks;
          const install = () => {
            if (laterHooks && !laterHooks.wanted(patternHook.index)) return;
            const hookedCount = this.registerHooks(hooks, source);
            if (patternHook.settled) {
              laterHooks?.installed(patternHook.index, hooks, hookedCount);
              return;
            }
            patternHook.settled = true;
            patternHook.settle(hooks);
          };
          if (patternHook.declaration.hookSettings.installEarly || this.frookyAgent.isTargetReady) {
            install();
          } else {
            waitingForTargetReady += hooks.length;
            void this.targetReady().then(install);
          }
        }
        this.warnAboutUnhookedLoad(module, waitingForTargetReady, source);
        if (patternHooks.every((patternHook) => patternHook.stopped)) stop();
      },
    );
    for (const patternHook of patternHooks) {
      if (!patternHook.stopped) laterHooks?.onRemoved(patternHook.index, () => stopPattern(patternHook));
    }
  }

  private resolveInLoadedModule(declaration: NativeHookDeclaration, module: Module, exports: ModuleExports): Resolution<NativeHook[] | null> {
    const hooks = resolveNativeHook(declaration, module, exports);
    if (!hooks || declaration.hookSettings.installEarly || this.frookyAgent.isTargetReady) return hooks;
    return this.targetReady().then(() => hooks);
  }

  private installWhileLoading(
    declaration: NativeHookDeclaration,
    module: Module,
    exports: ModuleExports,
    source?: string,
  ): NativeHook[] | null | Promise<NativeHook[] | null> {
    const hooks = resolveNativeHook(declaration, module, exports);
    if (!hooks) return null;
    if (declaration.hookSettings.installEarly || this.frookyAgent.isTargetReady) {
      this.registerHooks(hooks, source);
      return hooks;
    }
    return this.targetReady().then(() => {
      this.registerHooks(hooks, source);
      return hooks;
    });
  }

  private warnAboutUnhookedLoad(module: Module, waitingHooks: number, source?: string): void {
    if (waitingHooks === 0) return;
    logger.warn(
      `Module '${module.name}' loads before targetReady: ${plural(waitingHooks, "hook")} on it ${waitingHooks === 1 ? "is" : "are"} installed at targetReady, after its constructors and JNI_OnLoad ran. Set 'installEarly: true' to record their calls${fromSource(source)}`,
    );
  }

  private targetReady(): Promise<void> {
    return this.frookyAgent.targetReady ?? Promise.resolve();
  }

  protected installHooks(hooks: NativeHook[], source?: string): number {
    let countSuccessfulHooks = 0;
    // Compile before installing any hook because a hook on `mmap` would hang CModule compilation.
    if (hooks.length > 0) compileFilteredListener();

    for (const hook of hooks) {
      if (this.installedHooks.has(hook)) {
        countSuccessfulHooks++;
        continue;
      }
      if (this.failedHooks.has(hook)) continue;
      const target = describeNativeTarget(hook.moduleName, { symbol: hook.symbolName, offset: hook.offset });
      const previousHooks = this.listeners.hooksAt(hook.address);
      let installedHook: InstalledNativeHook | undefined;
      try {
        installedHook = this.createCallbacks(hook, target);
        this.listeners.add(hook.address, installedHook);
      } catch (e) {
        this.failedHooks.add(hook);
        logger.warn(`Failed to hook ${target}: ${e}`);
        installedHook?.callerFilter?.dispose();
        continue;
      }
      this.installedHooks.set(hook, installedHook);
      const alias = previousHooks.find((other) => other.target !== target);
      if (alias) {
        logger.warn(`${target} is the same function as ${alias.target} (${hook.address}): each call is recorded once per hook.`);
      }
      this.hookIndex.add(hook, {
        description: target,
        address: hook.address,
        module: hook.module,
        ranges: [{ start: hook.address, size: INTERCEPTOR_PATCH_BYTES }],
      });
      logger.info(`Hooked ${target} at ${hook.address}${fromSource(source)}`);
      installedHook.callerFilter?.report();
      countSuccessfulHooks++;
    }
    return countSuccessfulHooks;
  }

  public override crashHookLookup(): HookedCodeIndex<NativeHook> {
    return this.hookIndex;
  }

  protected targetOf(hook: NativeHook): Record<string, unknown> {
    return NativeHookEvent.targetOf(hook);
  }

  public describeInstalledHook(hook: NativeHook): string | undefined {
    return this.installedHooks.get(hook)?.target;
  }

  public otherHooksOnSameFunction(hook: NativeHook): NativeHook[] {
    return this.listeners
      .hooksAt(hook.address)
      .map((installedHook) => installedHook.hook)
      .filter((other) => other !== hook);
  }

  public unregisterHooks(hooks: NativeHook[]): void {
    for (const hook of hooks) {
      this.failedHooks.delete(hook);
      const installedHook = this.installedHooks.get(hook);
      if (!installedHook) continue;
      this.listeners.remove(hook.address, installedHook);
      installedHook.callerFilter?.dispose();
      this.installedHooks.delete(hook);
      this.hookIndex.delete(hook);
    }
  }

  // `params` and `returns` as the hook declares them, and what it leaves out as the function is known.
  private declarationOf(hook: NativeHook, target: string): KnownDeclaration {
    if ((hook.params !== undefined && hook.returns !== undefined) || hook.symbolName === undefined) return hook;
    const known = knownDeclaration(this.knownLibraries, hook.moduleName, hook.symbolName, hook.decoderSettings);
    if (!known) return hook;
    const declaration: KnownDeclaration = { params: hook.params ?? known.params, returns: hook.returns ?? known.returns };
    logger.debug(`${target} is decoded as the known function ${describeKnownFunction(hook.symbolName, declaration)}`);
    return declaration;
  }

  private planCalls(hook: NativeHook, target: string): NativeCallPlan {
    const { params, returns } = this.declarationOf(hook, target);
    const argDecoders = this.resolveArgDecoders(params, returns);
    const returnsVoid = returns?.type === "void";
    const retTypeDecoder = returns && !returnsVoid ? this.resolveRetTypeDecoder(returns) : undefined;
    const argSlots = planArgSlots(params);
    const floatRetSlot = planFloatRetTypeSlot(returns);
    const changes = planValueChanges(target, params, returns, argSlots, floatRetSlot !== undefined, this.buildJavaReference);
    return {
      hook,
      target,
      hashCode: addressHashCode(hook.address),
      argDecoders,
      retTypeDecoder,
      voidReturnValue: returnsVoid ? { type: "void", value: null } : undefined,
      readErrno: returns?.errno ? errnoReader(cTypeOf(returns)) : undefined,
      argSlots,
      takesFridaArgs: areFridaArgs(argSlots),
      floatRetSlot,
      changes,
      changesArgs: changes.changedIn.size > 0,
      changesResult: changes.returnSet !== undefined || changes.changedOut.size > 0,
      needsArgs: argDecoders.in.length > 0 || argDecoders.out.length > 0,
      recordsOnLeave: retTypeDecoder !== undefined || argDecoders.out.length > 0,
      recordsStackTrace: needsStackTrace(hook.hookSettings),
    };
  }

  private createCallbacks(hook: NativeHook, target: string): InstalledNativeHook {
    const plan = this.planCalls(hook, target);
    const { argSlots, floatRetSlot, changesArgs, changesResult, needsArgs, recordsOnLeave } = plan;
    const callerFilter = hook.hookSettings.callerFilter ? new NativeCallerFilter(hook.hookSettings.callerFilter, target) : undefined;
    const enterError = (e: unknown) => this.reportHookError(hook, e, `Error during 'onEnter' of ${target}`);
    const leaveError = (e: unknown) => this.reportHookError(hook, e, `Error during 'onLeave' of ${target}`);
    const enter = guardHookCode(this.enter.bind(this, plan), enterError);
    return {
      hook,
      target,
      callerFilter,
      argCount: needsArgs ? fridaArgCount(argSlots) : 0,
      readsFpRegisters: (needsArgs && argSlots.some((slot) => slot.kind === "float")) || (recordsOnLeave && floatRetSlot !== undefined),
      enter: callerFilter ? onlyMatchingCallers(hook, callerFilter, enter) : enter,
      ...(recordsOnLeave && {
        leave: guardHookCode(this.leave.bind(this, plan), leaveError),
      }),
      ...(changesArgs && {
        changeArgs: guardHookCode(this.changeArgs.bind(this, plan), enterError),
      }),
      ...(changesResult && {
        changeResult: guardHookCode(this.changeResult.bind(this, plan), leaveError),
      }),
    };
  }

  private record({ hook, hashCode }: NativeCallPlan, call: NativeHookCall, args: DecodedArgs, returnValue: DecodedReturnValue | undefined): void {
    this.frookyAgent.addEventToLog(new NativeHookEvent(hook, hashCode, args, returnValue, call.stackTrace), hook, call.decodeMs);
  }

  private enter(plan: NativeCallPlan, context: InvocationContext, args: InvocationArguments): NativeHookCall | undefined {
    const { hook, argDecoders, argSlots, takesFridaArgs, changesArgs } = plan;
    const logTarget = this.callLogTarget(plan.target);
    let argsIn: DecodedValue[] = [];
    let savedArgs: NativePointer[] | undefined;
    let decodeMs = 0;

    if (plan.needsArgs) {
      const effectiveArgs = takesFridaArgs ? args : collectArgs(args, context.context, argSlots);
      if (argDecoders.in.length > 0) {
        const decodeStart = Date.now();
        argsIn = this.decodeArgs(effectiveArgs, argDecoders.in, logTarget);
        decodeMs = Date.now() - decodeStart;
      }
      if (argDecoders.out.length > 0 || changesArgs) savedArgs = takesFridaArgs ? copyArgs(args, argSlots.length) : effectiveArgs;
    }

    const stackTrace = plan.recordsStackTrace
      ? this.stackTrace.build(hook.hookSettings, {
          ctx: context.context,
          unsafeContext: detectUnsafeContext(context.context),
          filterCallers: false,
        })
      : EMPTY_STACK_TRACE;

    const call: NativeHookCall = { logTarget, argsIn, savedArgs, stackTrace, decodeMs };
    if (plan.recordsOnLeave || changesArgs) return call;
    this.record(plan, call, { in: argsIn, out: [] }, plan.voidReturnValue);
    return undefined;
  }

  private changeArgs(plan: NativeCallPlan, context: InvocationContext, args: InvocationArguments, call: NativeHookCall): void {
    const { target, argDecoders, changes } = plan;
    const decodeStart = Date.now();
    const ownArgs = call.savedArgs!;
    applyWrites(target, changes.writesIn, ownArgs);
    for (const set of changes.sets) {
      const bits = set.bits();
      writeArgSlot(args, context.context, set.slot, bits);
      ownArgs[set.paramIndex] = bits;
    }
    call.argsIn = this.withChangedArgs(call.argsIn, argDecoders.in, ownArgs, call.logTarget, changes.changedIn);
    call.decodeMs += Date.now() - decodeStart;
    if (!plan.recordsOnLeave) this.record(plan, call, { in: call.argsIn, out: [] }, plan.voidReturnValue);
  }

  private leave(plan: NativeCallPlan, context: InvocationContext, returnValue: InvocationReturnValue, call: NativeHookCall, errno: number): void {
    const { argDecoders, retTypeDecoder, floatRetSlot, readErrno } = plan;
    const decodeStart = Date.now();
    // Decode return value first because `out` params with `length: $ret` depend on it.
    let decodedRetValue = plan.voidReturnValue;
    if (retTypeDecoder) {
      const floatRetBits =
        floatRetSlot && context.context && usesSeparateFloatRegisterFile() ? readFloatArgBits(context.context, floatRetSlot) : null;
      decodedRetValue = this.decodeValue(retTypeDecoder, floatRetBits ?? returnValue, this.returnValueTarget(call.logTarget));
      if (readErrno) decodedRetValue = { ...decodedRetValue, errno: readErrno(returnValue, errno) };
    }

    const decodedArgs: DecodedArgs = { in: call.argsIn, out: [] };
    if (argDecoders.out.length > 0) decodedArgs.out = this.decodeArgs(call.savedArgs!, argDecoders.out, call.logTarget, decodedRetValue);
    call.decodeMs += Date.now() - decodeStart;
    if (plan.changesResult) call.result = { args: decodedArgs, returnValue: decodedRetValue };
    else this.record(plan, call, decodedArgs, decodedRetValue);
  }

  private changeResult(plan: NativeCallPlan, context: InvocationContext, returnValue: InvocationReturnValue, call: NativeHookCall): void {
    if (!call.result) return;
    const { target, argDecoders, retTypeDecoder, changes } = plan;
    const { args: decodedArgs } = call.result;
    let decodedRetValue = call.result.returnValue;
    const decodeStart = Date.now();
    if (changes.writesOut.length > 0) {
      const ownArgs = call.savedArgs!;
      applyWrites(target, changes.writesOut, ownArgs);
      decodedArgs.out = this.withChangedArgs(decodedArgs.out!, argDecoders.out, ownArgs, call.logTarget, changes.changedOut, decodedRetValue);
    }
    if (changes.returnSet) {
      const { isFloat, byteLength } = changes.returnSet;
      const bits = changes.returnSet.bits();
      if (isFloat && context.context && usesSeparateFloatRegisterFile()) writeFloatRegister(context.context, 0, byteLength, bits);
      else returnValue.replace(bits);
      if (retTypeDecoder && decodedRetValue) {
        const what = this.returnValueTarget(call.logTarget);
        decodedRetValue = this.withDecodedSetValue(decodedRetValue, () => this.decodeValue(retTypeDecoder, bits, what), what);
      }
    }
    call.decodeMs += Date.now() - decodeStart;
    this.record(plan, call, decodedArgs, decodedRetValue);
  }
}
