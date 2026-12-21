import { FrookyAgent } from "../../FrookyAgent";
import { FunctionHook, FunctionListeners, NativeFiltering } from "../../gum/functionListeners";
import { HookedCodeIndex, INTERCEPTOR_PATCH_BYTES } from "../../gum/hookedCodeIndex";
import { moduleRegistry } from "../../gum/moduleRegistry";
import { NativeCallerFilter } from "../../gum/nativeCallerFilter";
import { compileFilteredListener } from "../../gum/nativeFilteredListener";
import {
  areFridaArgs,
  collectArgs,
  fridaArgCount,
  NativeArgSlot,
  planArgSlots,
  planFloatRetTypeSlot,
  readFloatArgBits,
  usesSeparateFloatRegisterFile,
} from "../../gum/nativeFloatArgs";
import { detectUnsafeContext } from "../../gum/unsafeContext";
import { Param, RetType } from "../../shared/decoders/decodable";
import { DecodedReturnValue, DecodedValue } from "../../shared/decoders/decodedValue";
import { countFilteredCall } from "../../shared/hook/hook";
import { enterHookCode, leaveHookCode } from "../../shared/hook/hookCodeGuard";
import { NativeHookDeclaration, NativeSymbolHookDeclaration } from "../../shared/hook/hookDeclaration";
import { DecodedArgs, HookManager, LaterHooks, ParamDecoder, Resolution, Waiting } from "../../shared/hook/hookManager";
import { cancelWhenAllRemoved } from "../../shared/hook/watchLookup";
import { describeNativeTarget } from "../../shared/inputParsing/inputNativeHookCollection";
import { logger } from "../../shared/logger";
import { EMPTY_STACK_TRACE, HookStackTrace, needsStackTrace, PlatformStackTrace } from "../../shared/platformStackTrace";
import { addressHashCode, compileNamePattern, fromSource, NamePattern, plural } from "../../shared/utils";
import { DecoderResolver } from "../../shared/decoders/decoderResolver";
import { NativeDecoderResolver } from "../decoders/nativeDecoderResolver";
import { errnoReader } from "../decoders/nativeErrno";
import { cTypeOf } from "../decoders/nativeFridaType";
import { describeKnownFunction, KnownDeclaration, knownDeclaration, KnownLibrary } from "../knownFunctions";
import { NativeModuleWatcher } from "../nativeModuleWatcher";
import { resolveNamedTypes } from "../nativeTypes";
import { ModuleExports, moduleExports, resolveNativeHook, resolveNativeHookInMatchingModule } from "./nativeAddressResolver";
import { NativeHook } from "./nativeHook";
import { NativeHookEvent } from "./nativeHookEvent";
import { SetNotSupported } from "../../shared/hook/setValue";
import {
  BitsSource,
  bytesSource,
  floatBits,
  JavaReferenceBuilder,
  nativeSetValue,
  NativeSetValue,
  writeArgSlot,
  writeFloatRegister,
} from "./nativeSetValue";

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

type PlannedSet = { bits: BitsSource; paramIndex: number; slot: NativeArgSlot };
type PlannedWrite = { paramIndex: number; bytes: Uint8Array };
type PlannedReturnSet = { bits: BitsSource; isFloat: boolean; byteLength: 4 | 8 };

type ValueChanges = {
  sets: PlannedSet[];
  writesIn: PlannedWrite[];
  writesOut: PlannedWrite[];
  returnSet?: PlannedReturnSet;
  // The parameters whose value changes before and after the call.
  changedIn: ReadonlySet<number>;
  changedOut: ReadonlySet<number>;
};

function sourceOf(built: NativeSetValue): BitsSource {
  if ("bits" in built) return built.bits;
  if ("bytes" in built) return bytesSource(built.bytes);
  const bits = floatBits(built.float, built.byteLength);
  return () => bits;
}

// Builds what a hook's `set` does, once at install time. A value the C type can't take is reported here, so
// that a running hook never checks it again.
function planValueChanges(
  target: string,
  params: Param[] | undefined,
  returns: RetType | undefined,
  argSlots: readonly NativeArgSlot[],
  returnsFloat: boolean,
  buildJavaReference?: JavaReferenceBuilder,
): ValueChanges {
  const sets: PlannedSet[] = [];
  const writesIn: PlannedWrite[] = [];
  const writesOut: PlannedWrite[] = [];
  let returnSet: PlannedReturnSet | undefined;

  const report = (what: string, e: unknown) => {
    const message = e instanceof SetNotSupported ? e.message : `failed to build the value: ${e}`;
    logger.warn(`${target}: ${what} ${message}. The hook records the call without changing the value.`);
  };

  (params ?? []).forEach((param, paramIndex) => {
    const slot = argSlots[paramIndex];
    if (param.settings.set === undefined) return;
    try {
      const built = nativeSetValue(param, param.settings.set, buildJavaReference);
      if ("bytes" in built) {
        // The app keeps its own pointer across the call, so an `out` or `inout` value goes into the memory it points at.
        if (param.direction === "in") {
          if (slot !== undefined) sets.push({ paramIndex, slot, bits: bytesSource(built.bytes) });
        } else if (param.direction === "out") {
          writesOut.push({ paramIndex, bytes: built.bytes });
        } else {
          writesIn.push({ paramIndex, bytes: built.bytes });
        }
        return;
      }
      if (param.direction === "out") {
        logger.warn(
          `${target}: 'set' on the parameter #${paramIndex} has no effect with 'direction: out', because the caller passes the argument before the call.`,
        );
        return;
      }
      if (slot !== undefined) sets.push({ paramIndex, slot, bits: sourceOf(built) });
    } catch (e) {
      report(`'set' of the parameter #${paramIndex}`, e);
    }
  });

  if (returns?.settings.set !== undefined) {
    try {
      const built = nativeSetValue(returns, returns.settings.set, buildJavaReference);
      returnSet = { bits: sourceOf(built), isFloat: returnsFloat, byteLength: "float" in built ? built.byteLength : 8 };
    } catch (e) {
      report("'set' of the return value", e);
    }
  }

  return {
    sets,
    writesIn,
    writesOut,
    returnSet,
    changedIn: new Set([...sets, ...writesIn].map(({ paramIndex }) => paramIndex)),
    changedOut: new Set(writesOut.map(({ paramIndex }) => paramIndex)),
  };
}

function applyWrites(target: string, writes: readonly PlannedWrite[], args: readonly NativePointer[]): void {
  for (const { paramIndex, bytes } of writes) {
    const pointer = args[paramIndex];
    if (pointer === undefined || pointer.isNull()) continue;
    try {
      pointer.writeByteArray(Array.from(bytes));
    } catch (e) {
      logger.warn(`${target}: 'set' of the parameter #${paramIndex} couldn't write into its memory: ${e}. It may be read-only.`);
    }
  }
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

  constructor(platformStackTrace: PlatformStackTrace, frookyAgent: FrookyAgent, options: NativeHookManagerOptions = {}) {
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
    for (const module of moduleRegistry.modules()) {
      const matches = matching(module);
      if (matches.length === 0) continue;
      const exports = moduleExports(module, true);
      for (const patternHook of matches) {
        const hooks = resolveNativeHookInMatchingModule(patternHook.declaration, module, exports);
        if (hooks.length > 0) loadedHooks.set(patternHook, [...(loadedHooks.get(patternHook) ?? []), ...hooks]);
      }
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

  public registerHooks(hooks: NativeHook[], source?: string): number {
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

  public crashHookLookup(): HookedCodeIndex<NativeHook> {
    return this.hookIndex;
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

  // Decodes a changed argument again, so that the event shows both values. decodeArg() takes all arguments, because
  // a `slice` reads the length from another one.
  private withChangedValues(
    decoded: DecodedValue[],
    paramDecoders: readonly ParamDecoder<NativePointer>[],
    args: readonly NativePointer[],
    logTarget: string,
    changedParams: ReadonlySet<number>,
    returnValue?: DecodedValue,
  ): DecodedValue[] {
    return decoded.map((value, index) => {
      const paramDecoder = paramDecoders[index];
      if (!paramDecoder || !changedParams.has(paramDecoder.argIndex)) return value;
      let setValue;
      try {
        setValue = this.decodeArg(args as NativePointer[], paramDecoder, logTarget, returnValue).value;
      } catch (e) {
        logger.debug(`Failed to decode the changed value of parameter #${paramDecoder.argIndex}: ${e}`);
      }
      const { value: originalValue, ...rest } = value;
      return { ...rest, originalValue, value: setValue };
    });
  }

  private createCallbacks(hook: NativeHook, target: string): InstalledNativeHook {
    const hookManager = this;
    const { params, returns } = this.declarationOf(hook, target);

    const argDecoders = this.resolveArgDecoders(params, returns);
    const returnsVoid = returns?.type === "void";
    const retTypeDecoder = returns && !returnsVoid ? this.resolveRetTypeDecoder(returns) : undefined;
    const voidReturnValue: DecodedReturnValue | undefined = returnsVoid ? { type: "void", value: null } : undefined;
    const readErrno = returns?.errno ? errnoReader(cTypeOf(returns)) : undefined;
    const argSlots = planArgSlots(params);
    const hasFloatArgs = argSlots.some((slot) => slot.kind === "float");
    const takesFridaArgs = areFridaArgs(argSlots);
    const floatRetSlot = planFloatRetTypeSlot(returns);
    const changes = planValueChanges(target, params, returns, argSlots, floatRetSlot !== undefined, this.buildJavaReference);
    const changesArgs = changes.changedIn.size > 0;
    const changesResult = changes.returnSet !== undefined || changes.changedOut.size > 0;
    const needsArgs = argDecoders.in.length > 0 || argDecoders.out.length > 0;
    const recordsOnLeave = retTypeDecoder !== undefined || argDecoders.out.length > 0;
    const recordsStackTrace = needsStackTrace(hook.hookSettings);
    const callerFilter = hook.hookSettings.callerFilter ? new NativeCallerFilter(hook.hookSettings.callerFilter, target) : undefined;
    const hashCode = addressHashCode(hook.address);

    const record = (call: NativeHookCall, args: DecodedArgs, returnValue: DecodedReturnValue | undefined): void => {
      hookManager.frookyAgent.addEventToLog(new NativeHookEvent(hook, hashCode, args, returnValue, call.stackTrace), hook, call.decodeMs);
    };

    const enter = (context: InvocationContext, args: InvocationArguments): NativeHookCall | undefined => {
      if (callerFilter && !callerFilter.matches(context.returnAddress)) {
        countFilteredCall(hook);
        return undefined;
      }
      const tid = enterHookCode();
      if (tid === undefined) return undefined;
      try {
        const logTarget = hookManager.callLogTarget(target);
        let argsIn: DecodedValue[] = [];
        let savedArgs: NativePointer[] | undefined;
        let decodeMs = 0;

        if (needsArgs && params) {
          const effectiveArgs = takesFridaArgs ? (args as unknown as NativePointer[]) : collectArgs(args, context.context, argSlots);
          if (argDecoders.in.length > 0) {
            const decodeStart = Date.now();
            argsIn = hookManager.decodeArgs(effectiveArgs, argDecoders.in, logTarget);
            decodeMs = Date.now() - decodeStart;
          }
          if (argDecoders.out.length > 0 || changesArgs) {
            if (!takesFridaArgs) {
              savedArgs = effectiveArgs;
            } else {
              const numArgs = params.length;
              savedArgs = new Array(numArgs);
              for (let i = 0; i < numArgs; i++) savedArgs[i] = args[i];
            }
          }
        }

        const stackTrace = recordsStackTrace
          ? hookManager.stackTrace.build(hook.hookSettings, {
              ctx: context.context,
              unsafeContext: detectUnsafeContext(context.context),
              filterCallers: false,
            })
          : EMPTY_STACK_TRACE;

        const call: NativeHookCall = { logTarget, argsIn, savedArgs, stackTrace, decodeMs };
        if (recordsOnLeave || changesArgs) return call;
        record(call, { in: argsIn, out: [] }, voidReturnValue);
      } catch (e) {
        hookManager.reportHookError(hook, e, `Error during 'onEnter' of ${target}`);
      } finally {
        leaveHookCode(tid);
      }
      return undefined;
    };

    const changeArgs = (context: InvocationContext, args: InvocationArguments, call: NativeHookCall): void => {
      const tid = enterHookCode();
      if (tid === undefined) return;
      try {
        const decodeStart = Date.now();
        const ownArgs = call.savedArgs!;
        applyWrites(target, changes.writesIn, ownArgs);
        for (const set of changes.sets) {
          const bits = set.bits();
          writeArgSlot(args, context.context, set.slot, bits);
          ownArgs[set.paramIndex] = bits;
        }
        call.argsIn = hookManager.withChangedValues(call.argsIn, argDecoders.in, ownArgs, call.logTarget, changes.changedIn);
        call.decodeMs += Date.now() - decodeStart;
        if (!recordsOnLeave) record(call, { in: call.argsIn, out: [] }, voidReturnValue);
      } catch (e) {
        hookManager.reportHookError(hook, e, `Error during 'onEnter' of ${target}`);
      } finally {
        leaveHookCode(tid);
      }
    };

    const leave = (context: InvocationContext, returnValue: InvocationReturnValue, call: NativeHookCall, errno: number): void => {
      const tid = enterHookCode();
      if (tid === undefined) return;
      try {
        const decodeStart = Date.now();
        // Decode return value first because `out` params with `length: $ret` depend on it.
        let decodedRetValue = voidReturnValue;
        if (retTypeDecoder) {
          const floatRetBits =
            floatRetSlot && context.context && usesSeparateFloatRegisterFile() ? readFloatArgBits(context.context, floatRetSlot) : null;
          decodedRetValue = hookManager.decodeValue(retTypeDecoder, floatRetBits ?? returnValue, hookManager.returnValueTarget(call.logTarget));
          if (readErrno) decodedRetValue = { ...decodedRetValue, errno: readErrno(returnValue, errno) };
        }

        const decodedArgs: DecodedArgs = { in: call.argsIn, out: [] };
        if (argDecoders.out.length > 0) {
          decodedArgs.out = hookManager.decodeArgs(call.savedArgs!, argDecoders.out, call.logTarget, decodedRetValue);
        }
        call.decodeMs += Date.now() - decodeStart;
        if (changesResult) call.result = { args: decodedArgs, returnValue: decodedRetValue };
        else record(call, decodedArgs, decodedRetValue);
      } catch (e) {
        hookManager.reportHookError(hook, e, `Error during 'onLeave' of ${target}`);
      } finally {
        leaveHookCode(tid);
      }
    };

    const changeResult = (context: InvocationContext, returnValue: InvocationReturnValue, call: NativeHookCall): void => {
      if (!call.result) return;
      const tid = enterHookCode();
      if (tid === undefined) return;
      try {
        const decodeStart = Date.now();
        const { args: decodedArgs } = call.result;
        let decodedRetValue = call.result.returnValue;
        if (changes.writesOut.length > 0) {
          const ownArgs = call.savedArgs!;
          applyWrites(target, changes.writesOut, ownArgs);
          decodedArgs.out = hookManager.withChangedValues(
            decodedArgs.out!,
            argDecoders.out,
            ownArgs,
            call.logTarget,
            changes.changedOut,
            decodedRetValue,
          );
        }
        if (changes.returnSet) {
          const { isFloat, byteLength } = changes.returnSet;
          const bits = changes.returnSet.bits();
          if (isFloat && context.context && usesSeparateFloatRegisterFile()) writeFloatRegister(context.context, 0, byteLength, bits);
          else returnValue.replace(bits);
          if (retTypeDecoder && decodedRetValue) {
            const setDecoded = hookManager.decodeValue(retTypeDecoder, bits, hookManager.returnValueTarget(call.logTarget));
            const { value, ...rest } = decodedRetValue;
            decodedRetValue = { ...rest, originalValue: value, value: setDecoded.value };
          }
        }
        call.decodeMs += Date.now() - decodeStart;
        record(call, decodedArgs, decodedRetValue);
      } catch (e) {
        hookManager.reportHookError(hook, e, `Error during 'onLeave' of ${target}`);
      } finally {
        leaveHookCode(tid);
      }
    };

    return {
      hook,
      target,
      callerFilter,
      argCount: needsArgs ? fridaArgCount(argSlots) : 0,
      readsFpRegisters: (needsArgs && hasFloatArgs) || (recordsOnLeave && floatRetSlot !== undefined),
      enter,
      ...(recordsOnLeave && { leave }),
      ...(changesArgs && { changeArgs }),
      ...(changesResult && { changeResult }),
    };
  }
}
