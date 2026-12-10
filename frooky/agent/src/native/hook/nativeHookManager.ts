import { FrookyAgent } from "../../FrookyAgent";
import { FunctionHook, FunctionListeners, NativeFiltering } from "../../interceptor/functionListeners";
import { HookedCodeIndex, INTERCEPTOR_PATCH_BYTES } from "../../interceptor/hookedCodeIndex";
import { NativeCallerFilter } from "../../interceptor/nativeCallerFilter";
import { compileFilteredListener } from "../../interceptor/nativeFilteredListener";
import { collectArgs, planArgSlots, planFloatRetTypeSlot, readFloatArgBits, usesSeparateFloatRegisterFile } from "../../interceptor/nativeFloatArgs";
import { detectUnsafeContext } from "../../interceptor/unsafeContext";
import { DecodedValue } from "../../shared/decoders/decodedValue";
import { countFilteredCall } from "../../shared/hook/hook";
import { enterHookCode, leaveHookCode } from "../../shared/hook/hookCodeGuard";
import { NativeHookDeclaration, NativeSymbolHookDeclaration } from "../../shared/hook/hookDeclaration";
import { DecodedArgs, HookManager, LaterHooks, Resolution, Waiting } from "../../shared/hook/hookManager";
import { describeNativeTarget } from "../../shared/inputParsing/inputNativeHookCollection";
import { logger } from "../../shared/logger";
import { EMPTY_STACK_TRACE, HookStackTrace, needsStackTrace, PlatformStackTrace } from "../../shared/platformStackTrace";
import { addressHashCode, compileNamePattern, fromSource, NamePattern, plural } from "../../shared/utils";
import { NativeDecoderResolver } from "../decoders/nativeDecoderResolver";
import { NativeErrnoDecoder } from "../decoders/nativeErrnoDecoder";
import { NativeModuleWatcher } from "../nativeModuleWatcher";
import { ModuleExports, moduleExports, resolveNativeHook, resolveNativeHookInMatchingModule } from "./nativeAddressResolver";
import { NativeHook } from "./nativeHook";
import { NativeHookEvent } from "./nativeHookEvent";

type ModulePatternHook = {
  index: number;
  inputHook: NativeSymbolHookDeclaration;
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

export class NativeHookManager extends HookManager<NativeHookDeclaration, NativeHook, NativePointer> {
  public readonly hookIndex = new HookedCodeIndex<NativeHook>();
  private readonly installedHooks = new Map<NativeHook, InstalledNativeHook>();
  private readonly moduleWatcher = new NativeModuleWatcher();
  private readonly listeners = new FunctionListeners<InvocationArguments, InvocationReturnValue, InstalledNativeHook>(
    (address, callbacks) => Interceptor.attach(address, callbacks),
    NATIVE_FILTERING,
    (address) => this.moduleWatcher.beforePatch(address),
  );

  constructor(platformStackTrace: PlatformStackTrace, frookyAgent: FrookyAgent) {
    super(NativeDecoderResolver, platformStackTrace, frookyAgent);
  }

  // Defers installation until targetReady for startup stability unless `early: true` is set.
  public async resolveHooks(
    inputHooks: NativeHookDeclaration[],
    source?: string,
    laterHooks?: LaterHooks<NativeHook[]>,
  ): Promise<Resolution<NativeHook[] | null>[]> {
    logger.info(
      `Resolving ${plural(inputHooks.length, "native hook")} in ${plural(new Set(inputHooks.map((h) => h.module)).size, "module")}${fromSource(source)}`,
    );
    const earlyCount = inputHooks.filter((inputHook) => inputHook.hookSettings.early).length;
    if (earlyCount > 0 && !this.frookyAgent.isTargetReady) {
      logger.info(`Early hooking: installing ${plural(earlyCount, "native hook")} with 'early: true' before targetReady${fromSource(source)}`);
    }

    const hookIndicesByModule = new Map<string, number[]>();
    const patternIndices: number[] = [];
    inputHooks.forEach((inputHook, i) => {
      if (inputHook.module.includes("*")) patternIndices.push(i);
      else hookIndicesByModule.set(inputHook.module, [...(hookIndicesByModule.get(inputHook.module) ?? []), i]);
    });

    const results: Resolution<NativeHook[] | null>[] = new Array(inputHooks.length);
    if (patternIndices.length > 0) this.resolveModulePatterns(inputHooks, patternIndices, results, source, laterHooks);
    for (const [moduleName, hookIndices] of hookIndicesByModule) {
      const loadedModule = Process.findModuleByName(moduleName);
      if (loadedModule) {
        logger.debug(`Module '${moduleName}' already loaded.`);
        const exports = moduleExports(loadedModule, true);
        for (const i of hookIndices) results[i] = this.resolveInLoadedModule(inputHooks[i], loadedModule, exports);
        continue;
      }
      let loaded = false;
      const { loaded: moduleHooks, cancel } = this.moduleWatcher.whenLoaded(moduleName, (module) => {
        loaded = true;
        const exports = moduleExports(module, false);
        const moduleResults = hookIndices.map((i) =>
          laterHooks && !laterHooks.wanted(i) ? null : this.installWhileLoading(inputHooks[i], module, exports, source),
        );
        this.warnAboutUnhookedLoad(module, moduleResults.filter((result) => result instanceof Promise).length, source);
        return moduleResults;
      });
      if (laterHooks) {
        const remaining = new Set(hookIndices);
        for (const i of hookIndices) {
          laterHooks.onRemoved(i, () => {
            remaining.delete(i);
            if (remaining.size === 0) cancel();
          });
        }
      }
      hookIndices.forEach((hookIndex, j) => {
        const hooks = moduleHooks.then((moduleResults) => moduleResults[j]);
        results[hookIndex] = this.targetReady().then<NativeHook[] | null | Waiting<NativeHook[] | null>>(() => (loaded ? hooks : { waiting: hooks }));
      });
    }
    return results;
  }

  private resolveModulePatterns(
    inputHooks: NativeHookDeclaration[],
    indices: number[],
    results: Resolution<NativeHook[] | null>[],
    source?: string,
    laterHooks?: LaterHooks<NativeHook[]>,
  ): void {
    const patternHooks: ModulePatternHook[] = [];
    for (const index of indices) {
      const inputHook = inputHooks[index];
      if (inputHook.symbol === undefined) {
        results[index] = null;
        continue;
      }
      let settle: (hooks: NativeHook[]) => void = () => {};
      const firstHooks = new Promise<NativeHook[]>((resolve) => (settle = resolve));
      patternHooks.push({
        index,
        inputHook,
        pattern: compileNamePattern(inputHook.module),
        found: false,
        settled: false,
        settle,
        firstHooks,
        stopped: false,
      });
    }
    // Track resolved module paths so the watcher does not hook the same module twice.
    const resolvedModules = new Set<string>();
    const matching = (module: Module) => patternHooks.filter((patternHook) => !patternHook.stopped && patternHook.pattern.test(module.name));

    const loadedHooks = new Map<ModulePatternHook, NativeHook[]>();
    for (const module of Process.enumerateModules()) {
      const matches = matching(module);
      if (matches.length === 0) continue;
      resolvedModules.add(module.path);
      const exports = moduleExports(module, true);
      for (const patternHook of matches) {
        const hooks = resolveNativeHookInMatchingModule(patternHook.inputHook, module, exports);
        if (hooks.length > 0) loadedHooks.set(patternHook, [...(loadedHooks.get(patternHook) ?? []), ...hooks]);
      }
    }
    for (const patternHook of patternHooks) {
      const hooks = loadedHooks.get(patternHook);
      if (hooks) {
        logger.debug(`${plural(hooks.length, "function")} in loaded modules matching '${patternHook.inputHook.module}' resolved.`);
        patternHook.found = patternHook.settled = true;
        patternHook.stopped = !laterHooks;
        results[patternHook.index] =
          patternHook.inputHook.hookSettings.early || this.frookyAgent.isTargetReady ? hooks : this.targetReady().then(() => hooks);
      } else {
        results[patternHook.index] = this.targetReady().then<NativeHook[] | Waiting<NativeHook[]>>(() =>
          patternHook.found ? patternHook.firstHooks : { waiting: patternHook.firstHooks },
        );
      }
    }

    let stop: () => void = () => {};
    stop = this.moduleWatcher.whenEachLoaded(
      (module) => !resolvedModules.has(module.path) && matching(module).length > 0,
      (module) => {
        resolvedModules.add(module.path);
        const exports = moduleExports(module, false);
        let waitingForTargetReady = 0;
        for (const patternHook of matching(module)) {
          if (laterHooks && !laterHooks.wanted(patternHook.index)) {
            patternHook.stopped = true;
            continue;
          }
          const hooks = resolveNativeHookInMatchingModule(patternHook.inputHook, module, exports);
          if (hooks.length === 0) continue;
          logger.debug(`Module '${module.name}' matches '${patternHook.inputHook.module}': ${plural(hooks.length, "function")} to hook.`);
          patternHook.found = true;
          patternHook.stopped = !laterHooks;
          const install = () => {
            if (laterHooks && !laterHooks.wanted(patternHook.index)) return;
            this.registerHooks(hooks, source);
            if (patternHook.settled) {
              laterHooks?.add(patternHook.index, hooks);
              return;
            }
            patternHook.settled = true;
            patternHook.settle(hooks);
          };
          if (patternHook.inputHook.hookSettings.early || this.frookyAgent.isTargetReady) {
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
      laterHooks?.onRemoved(patternHook.index, () => {
        patternHook.stopped = true;
        if (patternHooks.every((other) => other.stopped)) stop();
      });
    }
    if (patternHooks.every((patternHook) => patternHook.stopped)) stop();
  }

  private resolveInLoadedModule(inputHook: NativeHookDeclaration, module: Module, exports: ModuleExports): Resolution<NativeHook[] | null> {
    const hooks = resolveNativeHook(inputHook, module, exports);
    if (!hooks || inputHook.hookSettings.early || this.frookyAgent.isTargetReady) return hooks;
    return this.targetReady().then(() => hooks);
  }

  private installWhileLoading(
    inputHook: NativeHookDeclaration,
    module: Module,
    exports: ModuleExports,
    source?: string,
  ): NativeHook[] | null | Promise<NativeHook[] | null> {
    const hooks = resolveNativeHook(inputHook, module, exports);
    if (!hooks) return null;
    if (inputHook.hookSettings.early || this.frookyAgent.isTargetReady) {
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
      `Module '${module.name}' loads before targetReady: ${plural(waitingHooks, "hook")} on it ${waitingHooks === 1 ? "is" : "are"} installed at targetReady, after its constructors and JNI_OnLoad ran. Set 'early: true' to record their calls${fromSource(source)}`,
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
      const target = describeNativeTarget(hook.moduleName, { symbol: hook.symbolName, offset: hook.offset });
      const previousHooks = this.listeners.hooksAt(hook.symbolAddress);
      const installedHook = this.createCallbacks(hook, target);
      try {
        this.listeners.add(hook.symbolAddress, installedHook);
      } catch (e) {
        logger.warn(`Failed to hook ${target}: ${e}`);
        installedHook.callerFilter?.dispose();
        continue;
      }
      this.installedHooks.set(hook, installedHook);
      const alias = previousHooks.find((other) => other.target !== target);
      if (alias) {
        logger.warn(`${target} is the same function as ${alias.target} (${hook.symbolAddress}): each call is recorded once per hook.`);
      }
      this.hookIndex.add(hook, {
        description: target,
        address: hook.symbolAddress,
        module: hook.module,
        ranges: [{ start: hook.symbolAddress, size: INTERCEPTOR_PATCH_BYTES }],
      });
      logger.info(`Hooked ${target} at ${hook.symbolAddress}${fromSource(source)}`);
      if (installedHook.callerFilter) logger.debug(installedHook.callerFilter.describe());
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
      .hooksAt(hook.symbolAddress)
      .map((installedHook) => installedHook.hook)
      .filter((other) => other !== hook);
  }

  public unregisterHooks(hooks: NativeHook[]): void {
    for (const hook of hooks) {
      const installedHook = this.installedHooks.get(hook);
      if (!installedHook) continue;
      this.listeners.remove(hook.symbolAddress, installedHook);
      installedHook.callerFilter?.dispose();
      this.installedHooks.delete(hook);
      this.hookIndex.delete(hook);
    }
  }

  private createCallbacks(hook: NativeHook, target: string): InstalledNativeHook {
    const hookManager = this;
    const argDecoders = this.resolveArgDecoders(hook.params);
    const retTypeDecoder = hook.returns ? this.resolveRetTypeDecoder(hook.returns) : undefined;
    const argSlots = planArgSlots(hook.params);
    const hasFloatArgs = argSlots.some((slot) => slot.kind === "float");
    const intArgCount = argSlots.filter((slot) => slot.kind === "int").length;
    const floatRetSlot = planFloatRetTypeSlot(hook.returns);
    const needsArgs = argDecoders.in.length > 0 || argDecoders.out.length > 0;
    const recordsOnLeave = retTypeDecoder !== undefined || argDecoders.out.length > 0;
    const recordsStackTrace = needsStackTrace(hook.hookSettings);
    const callerFilter = hook.hookSettings.callerFilter.length > 0 ? new NativeCallerFilter(hook.hookSettings.callerFilter, target) : undefined;
    const hashCode = addressHashCode(hook.symbolAddress);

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

        if (needsArgs && hook.params) {
          const effectiveArgs = hasFloatArgs ? collectArgs(args, context.context, argSlots) : (args as unknown as NativePointer[]);
          if (argDecoders.in.length > 0) {
            const decodeStart = Date.now();
            argsIn = hookManager.decodeArgs(effectiveArgs, argDecoders.in, logTarget);
            decodeMs = Date.now() - decodeStart;
          }
          if (argDecoders.out.length > 0) {
            if (hasFloatArgs) {
              savedArgs = effectiveArgs;
            } else {
              const numArgs = hook.params.length;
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
        if (recordsOnLeave) return call;
        hookManager.frookyAgent.addEventToLog(new NativeHookEvent(hook, hashCode, { in: argsIn, out: [] }, undefined, stackTrace), hook, decodeMs);
      } catch (e) {
        hookManager.reportHookError(hook, e, `Error during 'onEnter' of ${target}`);
      } finally {
        leaveHookCode(tid);
      }
      return undefined;
    };

    const leave = (context: InvocationContext, returnValue: InvocationReturnValue, call: NativeHookCall, errno: number): void => {
      const tid = enterHookCode();
      if (tid === undefined) return;
      try {
        const decodeStart = Date.now();
        // Decode return value first because `out` params with `length: $ret` depend on it.
        let decodedRetValue: DecodedValue | undefined;
        if (retTypeDecoder) {
          const floatRetBits =
            floatRetSlot && context.context && usesSeparateFloatRegisterFile() ? readFloatArgBits(context.context, floatRetSlot) : null;
          decodedRetValue =
            retTypeDecoder instanceof NativeErrnoDecoder
              ? retTypeDecoder.decodeWithErrno(returnValue, errno, floatRetBits)
              : hookManager.decodeValue(retTypeDecoder, floatRetBits ?? returnValue, hookManager.returnValueTarget(call.logTarget));
        }

        const decodedArgs: DecodedArgs = { in: call.argsIn, out: [] };
        if (argDecoders.out.length > 0) {
          decodedArgs.out = hookManager.decodeArgs(call.savedArgs!, argDecoders.out, call.logTarget, decodedRetValue);
        }
        const decodeMs = call.decodeMs + Date.now() - decodeStart;

        hookManager.frookyAgent.addEventToLog(new NativeHookEvent(hook, hashCode, decodedArgs, decodedRetValue, call.stackTrace), hook, decodeMs);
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
      argCount: needsArgs ? (usesSeparateFloatRegisterFile() ? intArgCount : argSlots.length) : 0,
      readsFpRegisters: (needsArgs && hasFloatArgs) || (recordsOnLeave && floatRetSlot !== undefined),
      enter,
      ...(recordsOnLeave && { leave }),
    };
  }
}
