import Java from "frida-java-bridge";
import { FrookyAgent } from "../../FrookyAgent";
import { Decoder } from "../../shared/decoders/baseDecoder";
import { DecodedValue } from "../../shared/decoders/decodedValue";
import { countFilteredCall } from "../../shared/hook/hook";
import { enterHookCode, leaveHookCode } from "../../shared/hook/hookCodeGuard";
import { DecodedArgs, HookManager, LaterHooks, ParamDecoder, Resolution } from "../../shared/hook/hookManager";
import { JavaHookDeclaration } from "../../shared/hook/hookDeclaration";
import { watchLookup } from "../../shared/hook/watchLookup";
import { logger } from "../../shared/logger";
import { logTypeName, logTypeNames } from "../../shared/logTypeName";
import { HookStackTrace, needsStackTrace, PlatformStackTrace, UnsafeContext } from "../../shared/platformStackTrace";
import { fromSource, plural } from "../../shared/utils";
import { detectUnsafeContext } from "../../gum/unsafeContext";
import { JavaDecoderResolver } from "../decoders/javaDecoderResolver";
import { javaIdentityHashCode } from "../decoders/utils/javaValues";
import { awaitGcInstrumentation, initializeClass, installJavaHook, repairAccessFlags } from "../javaBridgeWorkarounds";
import { classFactoryOf } from "../javaClassFactories";
import { hookedClassName, JavaHook } from "./javaHook";
import { countCalls, ReplacementCalls, RetiredReplacements } from "./retiredReplacements";
import { resolveMethodHooks } from "./javaMethodResolver";
import { JavaClassResolver, MethodObserver } from "./javaClassResolver";
import { JavaHookEvent } from "./javaHookEvent";
import { javaSetValue } from "./javaSetValue";
import { SetNotSupported } from "../../shared/hook/setValue";
import { SetValue } from "../../shared/frookySettings";

// frida-java-bridge resolves Class.isAssignableFrom() and Class.isInstance() lazily via Method.getGenericReturnType(),
// which uses StringBuilder. Pre-resolve them before a ClassFactory's first hook to avoid infinite recursion when
// StringBuilder is hooked.
function resolveClassMembers(factory: Java.ClassFactory): void {
  const stringClass = factory.use("java.lang.String").class;
  stringClass.isAssignableFrom(stringClass);
  stringClass.isInstance(null);
}

function describeException(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// Replaces `value` by the pair of what the caller passed and what the app got.
function withSetValue(decoded: DecodedValue, setDecoded: DecodedValue | undefined): DecodedValue {
  const { value, ...rest } = decoded;
  return { ...rest, originalValue: value, setValue: setDecoded ? setDecoded.value : undefined };
}

const DETACH_RELEASE_TIMEOUT_MS = 3000;

type InstalledJavaHook = {
  hook: JavaHook;
  target: string;
  inArgDecoders: ParamDecoder<Java.Wrapper>[];
  outArgDecoders: ParamDecoder<Java.Wrapper>[];
  retTypeDecoder?: Decoder<Java.Wrapper>;
  needsStackTrace: boolean;
  filtersArgs: boolean;
  // Arguments that `set` replaces, by their index in `inArgDecoders`.
  paramSets: { decoderIndex: number; argIndex: number; set: SetValue }[];
  returnSet?: { set: SetValue };
  // A `set` the declared type can't take is reported once, not on every call.
  reportedSetErrors: Set<string>;
  // Retained JNI global reference for inheritedBy.isInstance(), disposed when the hook is removed.
  receiverClass?: Java.Wrapper;
};

type HookedOverload = ReplacementCalls & {
  method: Java.Method;
  target: string;
  hooks: InstalledJavaHook[];
  observers: MethodObserver[];
  barriers: (() => void)[];
};

type JavaHookCall = { installedHook: InstalledJavaHook; logTarget: string; stackTrace: HookStackTrace; decodedArgs: DecodedArgs; decodeMs: number };

export class JavaHookManager extends HookManager<JavaHookDeclaration, JavaHook, Java.Wrapper> {
  private readonly classResolver: JavaClassResolver;
  private readonly retiredReplacements: RetiredReplacements;

  constructor(platformStackTrace: PlatformStackTrace, frookyAgent: FrookyAgent, retiredReplacementIdleMs?: number) {
    super(JavaDecoderResolver, platformStackTrace, frookyAgent);
    this.retiredReplacements = new RetiredReplacements(retiredReplacementIdleMs);
    this.classResolver = new JavaClassResolver(
      (method, methodName, observer) => this.observe(method, methodName, observer),
      () => Promise.resolve(this.frookyAgent.targetReady),
    );
  }
  // Keyed by ArtMethod handle. frida-java-bridge allows one replacement per Method wrapper, so one dispatcher per
  // overload fans out to all hooks, observers, and barriers and reverts through the same wrapper.
  private readonly hookedOverloads = new Map<string, HookedOverload>();
  private readonly failedHooks = new WeakSet<JavaHook>();
  private readonly preparedFactories = new Set<Java.ClassFactory>();
  private detaching = false;

  async resolveHooks(
    declarations: JavaHookDeclaration[],
    source?: string,
    laterHooks?: LaterHooks<JavaHook[]>,
  ): Promise<Resolution<JavaHook[] | null>[]> {
    logger.info(
      `Resolving ${plural(declarations.length, "Java hook")} in ${plural(new Set(declarations.map((h) => h.javaClass)).size, "class", "classes")}${fromSource(source)}`,
    );

    const hookIndicesByClass = new Map<string, number[]>();
    declarations.forEach((declaration, i) => {
      const key = `${declaration.javaClass} ${declaration.classLoader ?? ""}`;
      hookIndicesByClass.set(key, [...(hookIndicesByClass.get(key) ?? []), i]);
    });

    const results: Resolution<JavaHook[] | null>[] = new Array(declarations.length);
    for (const hookIndices of hookIndicesByClass.values()) {
      const { javaClass, classLoader } = declarations[hookIndices[0]];
      const resolutions = watchLookup<Java.Wrapper[], JavaHook>({
        indices: hookIndices,
        keepMatching: javaClass.includes("*"),
        findNow: () => {
          const wrapper = this.classResolver.findImmediate(javaClass, classLoader);
          return wrapper ? [wrapper] : null;
        },
        hooksFor: (i, javaClasses) => resolveMethodHooks(javaClasses, declarations[i]),
        install: (hooks) => this.registerHooks(hooks, source),
        installFirstLate: true,
        laterHooks,
        subscribe: (handlers) => this.classResolver.watch(javaClass, classLoader, handlers),
      });
      hookIndices.forEach((hookIndex, j) => (results[hookIndex] = resolutions[j]));
    }
    return results;
  }

  observe(method: Java.Method, methodName: string, observer: MethodObserver): void {
    const overload = this.hookedOverload(method, `${logTypeName(method.holder.$className)}.${methodName}`);
    overload.observers = [...overload.observers, observer];
  }

  holdBack(method: Java.Method, methodName: string, wait: () => void): () => void {
    const key = method.handle.toString();
    const overload = this.hookedOverload(method, `${logTypeName(method.holder.$className)}.${methodName}`);
    overload.barriers = [...overload.barriers, wait];
    return () => {
      if (this.hookedOverloads.get(key) !== overload) return;
      overload.barriers = overload.barriers.filter((barrier) => barrier !== wait);
      this.revertUnused(new Set([key]));
    };
  }

  private hookedOverload(method: Java.Method, target: string): HookedOverload {
    const key = method.handle.toString();
    let overload = this.hookedOverloads.get(key);
    if (!overload) {
      if (this.detaching) throw new Error("frooky is detaching");
      this.prepareFactory(method.holder);
      awaitGcInstrumentation();
      initializeClass(method);
      const newOverload: HookedOverload = { method, target, hooks: [], observers: [], barriers: [], inFlight: 0, finished: 0 };
      if (newOverload.method.implementation !== null) {
        logger.warn(`${target} is already hooked (e.g. by a -l script): frooky's hook replaces the existing one, which no longer runs`);
      }
      installJavaHook(newOverload.method, this.createDispatcher(newOverload));
      repairAccessFlags(newOverload.method, target);
      overload = newOverload;
      this.hookedOverloads.set(key, overload);
    }
    return overload;
  }

  private prepareFactory(javaClass: Java.Wrapper): void {
    const factory = classFactoryOf(javaClass.class.getClassLoader());
    if (!this.preparedFactories.has(factory)) {
      resolveClassMembers(factory);
      this.preparedFactories.add(factory);
    }
  }

  registerHooks(hooks: JavaHook[], source?: string): number {
    let countSuccessfulHooks = 0;

    for (const hook of hooks) {
      if (this.installedHook(hook)) {
        countSuccessfulHooks++;
        continue;
      }
      if (this.failedHooks.has(hook)) continue;
      const target = `${logTypeName(hookedClassName(hook))}.${hook.methodName}`;
      let installedHook: InstalledJavaHook;
      let overload: HookedOverload;
      try {
        installedHook = this.prepareHook(hook, target);
        overload = this.hookedOverload(hook.method, `${logTypeName(hook.method.holder.$className)}.${hook.methodName}`);
      } catch (e) {
        this.failedHooks.add(hook);
        logger.warn(`Failed to hook ${target}: ${e}`);
        continue;
      }
      // Copy-on-write so an in-flight call finishes with the hooks it started with.
      overload.hooks = [...overload.hooks, installedHook];
      logger.info(`Hooked ${target}(${logTypeNames(hook.method.argumentTypes.map((t) => t.className ?? t.name))})${fromSource(source)}`);
      const { callerFilter } = hook.hookSettings;
      if (callerFilter) {
        logger.debug(`Caller filter on ${target}: records calls by their Java callers: ${JSON.stringify(callerFilter)}`);
      }

      countSuccessfulHooks++;
    }
    return countSuccessfulHooks;
  }

  describeInstalledHook(hook: JavaHook): string | undefined {
    return this.installedHook(hook)?.target;
  }

  otherHooksOnSameFunction(hook: JavaHook): JavaHook[] {
    const overload = this.hookedOverloads.get(hook.method.handle.toString());
    return overload ? overload.hooks.map((installedHook) => installedHook.hook).filter((other) => other !== hook) : [];
  }

  private installedHook(hook: JavaHook): InstalledJavaHook | undefined {
    return this.hookedOverloads.get(hook.method.handle.toString())?.hooks.find((installedHook) => installedHook.hook === hook);
  }

  unregisterHooks(hooks: JavaHook[]): void {
    const toRevert = new Set<string>();
    for (const hook of hooks) {
      this.failedHooks.delete(hook);
      const key = hook.method.handle.toString();
      const overload = this.hookedOverloads.get(key);
      const installedHook = overload?.hooks.find((installed) => installed.hook === hook);
      if (!overload || !installedHook) continue;

      overload.hooks = overload.hooks.filter((installed) => installed !== installedHook);
      this.releaseReceiverClass(overload, installedHook);
      toRevert.add(key);
    }
    this.revertUnused(toRevert);
  }

  // Revert in LIFO order so methods sharing an ART trampoline unwind cleanly.
  private revertUnused(keys: Set<string>): void {
    for (const key of [...this.hookedOverloads.keys()].reverse()) {
      if (!keys.has(key)) continue;
      const overload = this.hookedOverloads.get(key)!;
      if (overload.hooks.length > 0 || overload.observers.length > 0 || overload.barriers.length > 0) continue;
      try {
        this.retiredReplacements.revert(overload.method, overload);
      } catch (e) {
        logger.warn(`Failed to unhook ${overload.target}: ${e}`);
        continue;
      }
      this.hookedOverloads.delete(key);
    }
  }

  // Defer disposal until in-flight calls that may still check receiverClass finish.
  private releaseReceiverClass(overload: HookedOverload, installedHook: InstalledJavaHook): void {
    const { receiverClass } = installedHook;
    if (receiverClass) this.retiredReplacements.releaseWhenIdle(overload, () => receiverClass.$dispose());
  }

  async prepareDetach(): Promise<void> {
    this.detaching = true;
    // Revert in LIFO order so shared ART trampolines unwind cleanly.
    for (const overload of [...this.hookedOverloads.values()].reverse()) {
      try {
        this.retiredReplacements.revert(overload.method, overload);
      } catch (e) {
        logger.warn(`Failed to unhook ${overload.target}: ${e}`);
      }
      for (const installedHook of overload.hooks) this.releaseReceiverClass(overload, installedHook);
    }
    this.hookedOverloads.clear();
    if (!(await this.retiredReplacements.whenReleased(DETACH_RELEASE_TIMEOUT_MS))) {
      logger.warn(
        `${plural(this.retiredReplacements.size, "unhooked Java method")} still in use after ${DETACH_RELEASE_TIMEOUT_MS} ms, the app may crash when frooky detaches`,
      );
    }
  }

  private prepareHook(hook: JavaHook, target: string): InstalledJavaHook {
    const argDecoders = this.resolveArgDecoders(hook.params, hook.returns);
    const retTypeDecoder = hook.returns ? this.resolveRetTypeDecoder(hook.returns) : undefined;
    if (hook.inheritedBy) this.prepareFactory(hook.inheritedBy);
    const outOnlySets = (hook.params ?? []).filter((param) => param.direction === "out" && param.settings.set !== undefined);
    for (const param of outOnlySets) {
      logger.warn(
        `${target}: 'set' on the parameter '${logTypeName(param.type)}${param.name ? ` ${param.name}` : ""}' has no effect with 'direction: out', because Java passes references by value. Use the default 'direction: in'.`,
      );
    }
    const paramSets = argDecoders.in.flatMap((argDecoder, decoderIndex) => {
      const set = (hook.params ?? [])[argDecoder.argIndex]?.settings.set;
      return set === undefined ? [] : [{ decoderIndex, argIndex: argDecoder.argIndex, set }];
    });
    return {
      hook,
      target,
      inArgDecoders: argDecoders.in,
      outArgDecoders: argDecoders.out,
      retTypeDecoder,
      paramSets,
      ...(hook.returns?.settings.set !== undefined && { returnSet: { set: hook.returns.settings.set } }),
      reportedSetErrors: new Set<string>(),
      needsStackTrace: needsStackTrace(hook.hookSettings) || hook.hookSettings.callerFilter !== null,
      filtersArgs: argDecoders.in.some(({ matchesArgFilter }) => matchesArgFilter !== undefined),
      receiverClass: hook.inheritedBy ? Java.retain(hook.inheritedBy.class) : undefined,
    };
  }

  private createDispatcher(overload: HookedOverload): Java.MethodImplementation {
    const hookManager = this;
    return countCalls(overload, function (this: Java.Wrapper, ...args: Java.Wrapper[]) {
      return hookManager.dispatch(overload, this, args);
    });
  }

  private dispatch(overload: HookedOverload, instance: Java.Wrapper, args: Java.Wrapper[]): any {
    for (const wait of overload.barriers) wait();
    const enterTid = enterHookCode();
    if (enterTid === undefined) {
      const returnValue = overload.method.apply(instance, args);
      this.runObservers(overload, instance, args, returnValue);
      return returnValue;
    }
    const calls: JavaHookCall[] = [];
    try {
      let unsafeContext: UnsafeContext | undefined | null = null;
      const detectUnsafe = () => (unsafeContext === null ? (unsafeContext = detectUnsafeContext()) : unsafeContext);
      for (const installedHook of overload.hooks) {
        const call = this.enterHook(installedHook, instance, args, detectUnsafe);
        if (call) calls.push(call);
      }
      // After the filters, so that a call the hook doesn't record isn't changed either.
      for (const call of calls) this.applyParamSets(call, overload, args);
    } finally {
      leaveHookCode(enterTid);
    }

    let returnValue;
    try {
      returnValue = overload.method.apply(instance, args);
    } catch (e) {
      const throwTid = calls.length > 0 ? enterHookCode() : undefined;
      if (throwTid !== undefined) {
        try {
          for (const call of calls) this.leaveHook(call, instance, args, undefined, overload, describeException(e));
        } finally {
          leaveHookCode(throwTid);
        }
      }
      throw e;
    }

    if (calls.length === 0 && overload.observers.length === 0) return returnValue;
    const leaveTid = enterHookCode();
    if (leaveTid === undefined) return returnValue;
    let setReturnValue: { value: any } | undefined;
    try {
      this.runObservers(overload, instance, args, returnValue);
      for (const call of calls) {
        // Every hook records the value the method returned; the app gets the one of the last hook that sets it.
        setReturnValue = this.leaveHook(call, instance, args, returnValue, overload) ?? setReturnValue;
      }
    } finally {
      leaveHookCode(leaveTid);
    }
    return setReturnValue ? setReturnValue.value : returnValue;
  }

  private runObservers(overload: HookedOverload, instance: Java.Wrapper, args: Java.Wrapper[], returnValue: any): void {
    for (const observer of overload.observers) {
      try {
        observer(instance, args, returnValue);
      } catch (e) {
        logger.error(`Error in an observer of ${overload.target}: ${e}`);
      }
    }
  }

  private enterHook(
    installedHook: InstalledJavaHook,
    instance: Java.Wrapper,
    args: Java.Wrapper[],
    detectUnsafe: () => UnsafeContext | undefined,
  ): JavaHookCall | null {
    const { hook, target, inArgDecoders, receiverClass } = installedHook;
    // Check receiverClass before stack trace and decoders; enterHookCode() prevents re-entry if Class methods are hooked.
    if (receiverClass && !receiverClass.isInstance(instance)) {
      countFilteredCall(hook);
      return null;
    }
    const logTarget = this.callLogTarget(target);
    let filteredArgs: (DecodedValue | undefined)[] | undefined;
    let decodeMs = 0;
    // Before the callerFilter, which reads the whole Java stack.
    if (installedHook.filtersArgs) {
      const decodeStart = Date.now();
      try {
        filteredArgs = this.decodeFilteredArgs(args, inArgDecoders, logTarget);
      } catch (e) {
        this.reportHookError(hook, e, `Decoder error during 'onEnter' argument decoding of ${target}`);
        return null;
      }
      decodeMs = Date.now() - decodeStart;
    }
    let stackTrace: HookStackTrace;
    try {
      const unsafeContext = installedHook.needsStackTrace ? detectUnsafe() : undefined;
      stackTrace = this.stackTrace.build(hook.hookSettings, { unsafeContext, filterCallers: true });
    } catch (e) {
      this.reportHookError(hook, e, `Failed to build the stack trace of ${target}`);
      return null;
    }

    const decodedArgs: DecodedArgs = { in: [], out: [] };
    const decodeStart = Date.now();
    if (inArgDecoders.length > 0) {
      try {
        decodedArgs.in = this.decodeArgs(args, inArgDecoders, logTarget, undefined, filteredArgs);
      } catch (e) {
        this.reportHookError(hook, e, `Decoder error during 'onEnter' argument decoding of ${target}`);
        return null;
      }
    }
    return { installedHook, logTarget, stackTrace, decodedArgs, decodeMs: decodeMs + Date.now() - decodeStart };
  }

  // Builds the value of a `set` and reports a type that frooky can't build once per hook.
  private buildSetValue(installedHook: InstalledJavaHook, javaType: Java.Type, set: SetValue, what: string): { value: any } | undefined {
    try {
      return { value: javaSetValue(javaType, set) };
    } catch (e) {
      const message = e instanceof SetNotSupported ? e.message : `failed to build the value: ${describeException(e)}`;
      const key = `${what}: ${message}`;
      if (!installedHook.reportedSetErrors.has(key)) {
        installedHook.reportedSetErrors.add(key);
        logger.warn(`${installedHook.target}: ${what} ${message}. The hook records the call without changing the value.`);
      }
      return undefined;
    }
  }

  private applyParamSets(call: JavaHookCall, overload: HookedOverload, args: Java.Wrapper[]): void {
    const { installedHook } = call;
    for (const { decoderIndex, argIndex, set } of installedHook.paramSets) {
      const javaType = overload.method.argumentTypes[argIndex];
      if (javaType === undefined) continue;
      const built = this.buildSetValue(installedHook, javaType, set, `'set' of the parameter #${argIndex}`);
      if (!built) continue;
      args[argIndex] = built.value;
      const decoded = call.decodedArgs.in?.[decoderIndex];
      if (decoded === undefined) continue;
      const paramDecoder = installedHook.inArgDecoders[decoderIndex];
      const setDecoded = this.tryDecodeSetValue(installedHook, paramDecoder.decoder, built.value, `parameter #${argIndex}`);
      call.decodedArgs.in![decoderIndex] = withSetValue(decoded, setDecoded);
    }
  }

  private tryDecodeSetValue(installedHook: InstalledJavaHook, decoder: Decoder<Java.Wrapper>, value: any, what: string): DecodedValue | undefined {
    try {
      return this.decodeValue(decoder, value, `the set value of ${what}`);
    } catch (e) {
      logger.debug(`${installedHook.target}: failed to decode the set value of ${what}: ${describeException(e)}`);
      return undefined;
    }
  }

  private leaveHook(
    call: JavaHookCall,
    instance: Java.Wrapper,
    args: Java.Wrapper[],
    returnValue: any,
    overload?: HookedOverload,
    exception?: string,
  ): { value: any } | undefined {
    const { hook, target, outArgDecoders, retTypeDecoder } = call.installedHook;
    const { decodedArgs, logTarget } = call;
    if (exception !== undefined) {
      const hashCode = hook.methodType === "instance" ? javaIdentityHashCode(instance) : undefined;
      const event = new JavaHookEvent(hook, hashCode, decodedArgs, undefined, call.stackTrace, exception);
      this.frookyAgent.addEventToLog(event, hook, call.decodeMs);
      return undefined;
    }
    const decodeStart = Date.now();
    // Decode return value first so 'out' parameters with length '$ret' can use it.
    let decodedRetValue: DecodedValue | undefined;
    if (retTypeDecoder) {
      try {
        decodedRetValue = this.decodeValue(retTypeDecoder, returnValue, this.returnValueTarget(logTarget));
      } catch (e) {
        logger.error(`Decoder error during return value decoding of ${target}: ${e}`);
        return undefined;
      }
    }

    if (outArgDecoders.length > 0) {
      try {
        decodedArgs.out = this.decodeArgs(args, outArgDecoders, logTarget, decodedRetValue);
      } catch (e) {
        this.reportHookError(hook, e, `Decoder error during 'onLeave' argument decoding of ${target}`);
        return undefined;
      }
    }

    let setReturnValue: { value: any } | undefined;
    const { returnSet } = call.installedHook;
    if (returnSet && overload) {
      setReturnValue = this.buildSetValue(call.installedHook, overload.method.returnType, returnSet.set, "'set' of the return value");
      if (setReturnValue && decodedRetValue && retTypeDecoder) {
        const setDecoded = this.tryDecodeSetValue(call.installedHook, retTypeDecoder, setReturnValue.value, "the return value");
        decodedRetValue = withSetValue(decodedRetValue, setDecoded);
      }
    }
    const decodeMs = call.decodeMs + Date.now() - decodeStart;

    const hashCode = hook.methodType === "instance" ? javaIdentityHashCode(instance) : undefined;
    this.frookyAgent.addEventToLog(new JavaHookEvent(hook, hashCode, decodedArgs, decodedRetValue, call.stackTrace), hook, decodeMs);
    return setReturnValue;
  }
}
