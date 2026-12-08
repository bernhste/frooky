import { FrookyAgent } from "../../FrookyAgent";
import { Decoder } from "../../shared/decoders/baseDecoder";
import { DecodedValue } from "../../shared/decoders/decodedValue";
import { enterHookCode, leaveHookCode } from "../../shared/hook/hookCodeGuard";
import { countFilteredCall, keepNativeFilteredCalls } from "../../shared/hook/hook";
import { DecodedArgs, HookManager, LaterHooks, ParamDecoder, Resolution, Waiting } from "../../shared/hook/hookManager";
import { NativeHookDeclaration, NativeSymbolHookDeclaration } from "../../shared/hook/hookDeclaration";
import { describeNativeTarget } from "../../shared/inputParsing/inputNativeHookCollection";
import { logger } from "../../shared/logger";
import { EMPTY_STACK_TRACE, HookStackTrace, needsStackTrace, PlatformStackTrace, UnsafeContext } from "../../shared/platformStackTrace";
import { compileNamePattern, fromSource, NamePattern, plural } from "../../shared/utils";
import { NativeDecoderResolver } from "../decoders/nativeDecoderResolver";
import { detectUnsafeContext } from "../unsafeContext";
import { NativeCallerFilter } from "../nativeCallerFilter";
import { NativeModuleWatcher } from "../nativeModuleWatcher";
import { NativeErrnoDecoder } from "../decoders/nativeErrnoDecoder";
import { collectArgs, planArgSlots, planFloatRetTypeSlot, readFloatArgBits, usesSeparateFloatRegisterFile } from "./nativeFloatArgs";
import { ModuleExports, moduleExports, resolveNativeHook, resolveNativeHookInMatchingModule } from "./nativeAddressResolver";
import { INTERCEPTOR_PATCH_BYTES, NativeHook } from "./nativeHook";
import { HookedCodeIndex } from "./hookedCodeIndex";
import { addressHashCode, NativeHookEvent } from "./nativeHookEvent";
import { compileFilteredListener, MAX_FILTERED_ARGS, ModuleRange, NativeFilteredListener } from "./nativeFilteredListener";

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

type InstalledNativeHook = {
  hook: NativeHook;
  target: string;
  inArgDecoders: ParamDecoder<NativePointer>[];
  outArgDecoders: ParamDecoder<NativePointer>[];
  retTypeDecoder?: Decoder<NativePointer>;
  argSlots: ReturnType<typeof planArgSlots>;
  hasFloatArgs: boolean;
  floatRetSlot: ReturnType<typeof planFloatRetTypeSlot>;
  needsStackTrace: boolean;
  callerFilter?: NativeCallerFilter;
  hashCode: string;
};

type HookedFunction = { address: NativePointer; listener?: InvocationListener; native?: NativeFilteredListener; hooks: InstalledNativeHook[] };

function jsListenerReason(hooks: InstalledNativeHook[]): string | undefined {
  for (const { hook, callerFilter, hasFloatArgs, floatRetSlot } of hooks) {
    if (!callerFilter) return "a hook has no callerFilter";
    if (hook.hookSettings.nativeStackTrace) return "a hook records native stack traces";
    if (hasFloatArgs || floatRetSlot) return "a hook decodes float or double values";
    if ((hook.params?.length ?? 0) > MAX_FILTERED_ARGS) return `a hook has more than ${MAX_FILTERED_ARGS} params`;
  }
  return undefined;
}

function callerRanges(hooks: InstalledNativeHook[]): ModuleRange[] {
  return hooks.flatMap((installedHook) => installedHook.callerFilter?.moduleRanges ?? []);
}

// Plain loop to avoid closure allocation on every call of a hot function.
function passesAnyCallerFilter(hooks: InstalledNativeHook[], returnAddress: NativePointer): boolean {
  for (let i = 0; i < hooks.length; i++) {
    const callerFilter = hooks[i].callerFilter;
    if (!callerFilter || callerFilter.matches(returnAddress)) return true;
  }
  return false;
}

type NativeHookCall = {
  installedHook: InstalledNativeHook;
  logTarget: string;
  argsIn: DecodedValue[];
  // Snapshot for `out` params because InvocationArguments is only valid during onEnter.
  savedArgs?: NativePointer[];
  stackTrace: HookStackTrace;
  decodeMs: number;
};

export class NativeHookManager extends HookManager<NativeHookDeclaration, NativeHook, NativePointer> {
  public readonly hookIndex = new HookedCodeIndex<NativeHook>();
  private readonly hookedFunctions = new Map<string, HookedFunction>();
  private readonly moduleWatcher = new NativeModuleWatcher();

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
      if (this.hookIndex.has(hook)) {
        countSuccessfulHooks++;
        continue;
      }
      const target = describeNativeTarget(hook.moduleName, { symbol: hook.symbolName, offset: hook.offset });
      const installedHook = this.prepareHook(hook, target);

      const key = hook.symbolAddress.toString();
      const hookedFunction: HookedFunction = this.hookedFunctions.get(key) ?? { address: hook.symbolAddress, hooks: [] };
      const previousHooks = hookedFunction.hooks;
      // Copy-on-write so in-flight calls keep running the hooks active at entry.
      hookedFunction.hooks = [...previousHooks, installedHook];
      try {
        this.updateListener(hookedFunction, target);
      } catch (e) {
        logger.warn(`Failed to hook ${target}: ${e}`);
        installedHook.callerFilter?.dispose();
        hookedFunction.hooks = previousHooks;
        if (previousHooks.length > 0) this.tryUpdateListener(hookedFunction, target);
        continue;
      }
      this.hookedFunctions.set(key, hookedFunction);
      if (installedHook.callerFilter) {
        installedHook.callerFilter.onChange = () => hookedFunction.native?.setRanges(callerRanges(hookedFunction.hooks));
      }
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
    return this.hookedFunctions.get(hook.symbolAddress.toString())?.hooks.find((installedHook) => installedHook.hook === hook)?.target;
  }

  public otherHooksOnSameFunction(hook: NativeHook): NativeHook[] {
    const hookedFunction = this.hookedFunctions.get(hook.symbolAddress.toString());
    return hookedFunction ? hookedFunction.hooks.map((installedHook) => installedHook.hook).filter((other) => other !== hook) : [];
  }

  public unregisterHooks(hooks: NativeHook[]): void {
    for (const hook of hooks) {
      const key = hook.symbolAddress.toString();
      const hookedFunction = this.hookedFunctions.get(key);
      const index = hookedFunction ? hookedFunction.hooks.findIndex((installedHook) => installedHook.hook === hook) : -1;
      if (!hookedFunction || index < 0) continue;

      hookedFunction.hooks[index].callerFilter?.dispose();
      keepNativeFilteredCalls(hook);
      hookedFunction.hooks = hookedFunction.hooks.filter((_, i) => i !== index);
      hook.listener = undefined;
      if (!hookedFunction.hooks.some((installedHook) => installedHook.hook === hook)) this.hookIndex.delete(hook);
      if (hookedFunction.hooks.length > 0) {
        // The remaining hooks may now qualify for a NativeFilteredListener.
        this.tryUpdateListener(hookedFunction, hookedFunction.hooks[0].target);
        continue;
      }

      this.hookedFunctions.delete(key);
      this.detachListener(hookedFunction);
    }
  }

  private updateListener(hookedFunction: HookedFunction, target: string): void {
    const { hooks } = hookedFunction;
    if (!hookedFunction.listener) this.moduleWatcher.beforePatch(hookedFunction.address);
    let reason = jsListenerReason(hooks);
    if (reason === undefined) {
      const argCount = Math.max(0, ...hooks.map((installedHook) => installedHook.hook.params?.length ?? 0));
      if (!hookedFunction.native) {
        this.detachListener(hookedFunction);
        try {
          hookedFunction.native = new NativeFilteredListener(
            hookedFunction.address,
            callerRanges(hooks),
            argCount,
            (args, returnAddress, sp) => this.enterHooks(hookedFunction.hooks, args, { sp } as CpuContext, returnAddress),
            (calls, returnValue, errno) => this.leaveHooks(calls as NativeHookCall[], returnValue as InvocationReturnValue, undefined, errno),
          );
          hookedFunction.listener = hookedFunction.native.listener;
          logger.debug(`Caller filter on ${target}: checked in native code`);
        } catch (e) {
          reason = `the native caller filter failed: ${e}`;
        }
      } else {
        hookedFunction.native.setRanges(callerRanges(hooks));
        hookedFunction.native.setArgCount(argCount);
      }
    }
    if (reason !== undefined && (hookedFunction.native || !hookedFunction.listener)) {
      this.detachListener(hookedFunction);
      hookedFunction.listener = Interceptor.attach(hookedFunction.address, this.createDispatcher(hookedFunction));
      if (hooks.some((installedHook) => installedHook.callerFilter)) logger.debug(`Caller filter on ${target}: checked in JS, as ${reason}`);
    }
    const native = hookedFunction.native;
    for (const { hook } of hooks) {
      hook.listener = hookedFunction.listener;
      if (native && !hook.nativeFilteredCalls) {
        const before = native.filteredCalls;
        hook.nativeFilteredCalls = () => native.filteredCalls - before;
      }
    }
  }

  private tryUpdateListener(hookedFunction: HookedFunction, target: string): void {
    try {
      this.updateListener(hookedFunction, target);
    } catch (e) {
      logger.warn(`Failed to update the hook of ${target}: ${e}`);
    }
  }

  private detachListener(hookedFunction: HookedFunction): void {
    if (hookedFunction.native) {
      for (const { hook } of hookedFunction.hooks) keepNativeFilteredCalls(hook);
      hookedFunction.native.detach();
    } else if (hookedFunction.listener) {
      hookedFunction.listener.detach();
      // Flush because updateListener() may attach another listener to the same address; see NativeFilteredListener.detach().
      Interceptor.flush();
    }
    hookedFunction.native = undefined;
    hookedFunction.listener = undefined;
  }

  private prepareHook(hook: NativeHook, target: string): InstalledNativeHook {
    const argDecoders = this.resolveArgDecoders(hook.params);
    const argSlots = planArgSlots(hook.params);
    return {
      hook,
      target,
      inArgDecoders: argDecoders.in,
      outArgDecoders: argDecoders.out,
      retTypeDecoder: hook.returns ? this.resolveRetTypeDecoder(hook.returns) : undefined,
      argSlots,
      hasFloatArgs: argSlots.some((slot) => slot.kind === "float"),
      floatRetSlot: planFloatRetTypeSlot(hook.returns),
      needsStackTrace: needsStackTrace(hook.hookSettings),
      callerFilter: hook.hookSettings.callerFilter.length > 0 ? new NativeCallerFilter(hook.hookSettings.callerFilter, target) : undefined,
      hashCode: addressHashCode(hook.symbolAddress),
    };
  }

  // One Interceptor listener per function runs all of its hooks: the Interceptor keeps per-call data for only
  // two listeners with both onEnter and onLeave, and skips every onLeave of a function with more of them.
  private createDispatcher(hookedFunction: HookedFunction): InvocationListenerCallbacks {
    const hookManager = this;
    // Store per-call state on `this` (Frida's invocation context) for thread safety and recursion.
    return {
      onEnter: function (args: NativePointer[]) {
        this.calls = undefined;
        const returnAddress = this.returnAddress;
        const hooks = hookedFunction.hooks;
        if (!passesAnyCallerFilter(hooks, returnAddress)) {
          for (let i = 0; i < hooks.length; i++) countFilteredCall(hooks[i].hook);
          return;
        }
        this.calls = hookManager.enterHooks(hooks, args, this.context, returnAddress);
      },
      onLeave: function (returnValue: InvocationReturnValue) {
        const calls: NativeHookCall[] | undefined = this.calls;
        if (!calls) return;
        // Capture errno before any agent code can clobber it.
        const errno = this.errno;
        hookManager.leaveHooks(calls, returnValue, this.context, errno);
      },
    };
  }

  // `context` only contains `sp` when called from NativeFilteredListener.
  private enterHooks(
    hooks: InstalledNativeHook[],
    args: InvocationArguments | NativePointer[],
    context: CpuContext,
    returnAddress: NativePointer,
  ): NativeHookCall[] | undefined {
    const tid = enterHookCode();
    if (tid === undefined) return undefined;
    try {
      const calls: NativeHookCall[] = [];
      let unsafeContext: UnsafeContext | undefined | null = null;
      const detectUnsafe = () => (unsafeContext === null ? (unsafeContext = detectUnsafeContext(context)) : unsafeContext);
      for (const installedHook of hooks) {
        const call = this.enterHook(installedHook, args, context, returnAddress, detectUnsafe);
        if (call) calls.push(call);
      }
      return calls.length > 0 ? calls : undefined;
    } finally {
      leaveHookCode(tid);
    }
  }

  private leaveHooks(calls: NativeHookCall[], returnValue: InvocationReturnValue, context: CpuContext | undefined, errno: number): void {
    const tid = enterHookCode();
    if (tid === undefined) return;
    try {
      for (const call of calls) {
        this.leaveHook(call, returnValue, context, errno);
      }
    } finally {
      leaveHookCode(tid);
    }
  }

  private enterHook(
    installedHook: InstalledNativeHook,
    args: InvocationArguments | NativePointer[],
    context: CpuContext,
    returnAddress: NativePointer,
    detectUnsafe: () => UnsafeContext | undefined,
  ): NativeHookCall | null {
    const { hook, target, inArgDecoders, outArgDecoders, argSlots, hasFloatArgs, callerFilter } = installedHook;
    if (callerFilter && !callerFilter.matches(returnAddress)) {
      countFilteredCall(hook);
      return null;
    }
    try {
      const call: NativeHookCall = { installedHook, logTarget: this.callLogTarget(target), argsIn: [], stackTrace: EMPTY_STACK_TRACE, decodeMs: 0 };
      if (hook.params) {
        const effectiveArgs = hasFloatArgs ? collectArgs(args, context, argSlots) : (args as unknown as NativePointer[]);

        if (inArgDecoders.length > 0) {
          const decodeStart = Date.now();
          call.argsIn = this.decodeArgs(effectiveArgs, inArgDecoders, call.logTarget);
          call.decodeMs = Date.now() - decodeStart;
        }

        if (outArgDecoders.length > 0) {
          if (hasFloatArgs) {
            call.savedArgs = effectiveArgs;
          } else {
            const numArgs = hook.params.length;
            const saved: NativePointer[] = new Array(numArgs);
            for (let i = 0; i < numArgs; i++) {
              saved[i] = args[i];
            }
            call.savedArgs = saved;
          }
        }
      }

      if (installedHook.needsStackTrace) {
        call.stackTrace = this.stackTrace.build(hook.hookSettings, {
          ctx: context,
          unsafeContext: detectUnsafe(),
          filterCallers: false,
        });
      }
      return call;
    } catch (e) {
      this.reportHookError(hook, e, `Error during 'onEnter' of ${target}`);
      return null;
    }
  }

  private leaveHook(call: NativeHookCall, returnValue: InvocationReturnValue, context: CpuContext | undefined, errno: number): void {
    const { hook, target, outArgDecoders, retTypeDecoder, floatRetSlot } = call.installedHook;
    try {
      const decodeStart = Date.now();
      // Decode return value first because `out` params with `length: $ret` depend on it.
      let decodedRetValue: DecodedValue | undefined;
      if (retTypeDecoder) {
        const floatRetBits = floatRetSlot && context && usesSeparateFloatRegisterFile() ? readFloatArgBits(context, floatRetSlot) : null;
        decodedRetValue =
          retTypeDecoder instanceof NativeErrnoDecoder
            ? retTypeDecoder.decodeWithErrno(returnValue, errno, floatRetBits)
            : this.decodeValue(retTypeDecoder, floatRetBits ?? returnValue, this.returnValueTarget(call.logTarget));
      }

      const decodedArgs: DecodedArgs = { in: call.argsIn, out: [] };
      if (outArgDecoders.length > 0) {
        decodedArgs.out = this.decodeArgs(call.savedArgs!, outArgDecoders, call.logTarget, decodedRetValue);
      }
      const decodeMs = call.decodeMs + Date.now() - decodeStart;

      this.frookyAgent.addEventToLog(
        new NativeHookEvent(hook, call.installedHook.hashCode, decodedArgs, decodedRetValue, call.stackTrace),
        hook,
        decodeMs,
      );
    } catch (e) {
      this.reportHookError(hook, e, `Error during 'onLeave' of ${target}`);
    }
  }
}
