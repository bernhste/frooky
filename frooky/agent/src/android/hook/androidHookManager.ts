import Java from "frida-java-bridge";
import { FrookyAgent } from "../../FrookyAgent";
import { Decoder } from "../../shared/decoders/baseDecoder";
import { DecodedValue } from "../../shared/decoders/decodedValue";
import { countFilteredCall } from "../../shared/hook/hook";
import { enterHookCode, leaveHookCode } from "../../shared/hook/hookCodeGuard";
import { DecodedArgs, HookManager, LaterHooks, mapResolution, ParamDecoder, Resolution } from "../../shared/hook/hookManager";
import { JavaHookDeclaration } from "../../shared/hook/hookDeclaration";
import { logger } from "../../shared/logger";
import { HookStackTrace, needsStackTrace, PlatformStackTrace, UnsafeContext } from "../../shared/platformStackTrace";
import { fromSource, plural } from "../../shared/utils";
import { detectUnsafeContext } from "../../native/unsafeContext";
import { JavaDecoderResolver } from "../decoders/javaDecoderResolver";
import { javaIdentityHashCode } from "../decoders/utils/javaValues";
import { awaitGcInstrumentation, initializeClass, installJavaHook, repairAccessFlags } from "../javaBridgeWorkarounds";
import { classFactoryOf } from "../javaClassFactories";
import { hookedClassName, JavaHook } from "./javaHook";
import { countCalls, ReplacementCalls, RetiredReplacements } from "./retiredReplacements";
import { resolveMethodHooks } from "./javaMethodResolver";
import { JavaClassResolver, LaterClasses, MethodObserver } from "./javaClassResolver";
import { JavaHookEvent } from "./javaHookEvent";

// frida-java-bridge looks up Class.isAssignableFrom() and Class.isInstance() of a ClassFactory when it first converts
// a value of an object type, e.g. the return value of an original method. The lookup calls
// Method.getGenericReturnType(), which ART builds with StringBuilder: with StringBuilder hooked, the conversion runs
// the hook again before the lookup finishes, until the stack overflows. Done before the factory's first hook instead.
function resolveClassMembers(factory: Java.ClassFactory): void {
  const stringClass = factory.use("java.lang.String").class;
  stringClass.isAssignableFrom(stringClass);
  stringClass.isInstance(null);
}

// e.g. `java.lang.ClassNotFoundException: com.example.Missing`, as frida-java-bridge words the exception of a method
function describeException(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// How long prepareDetach() waits for the threads inside reverted replacements
const DETACH_RELEASE_TIMEOUT_MS = 3000;

export type MethodType = "static" | "instance";

// A registered hook with the decoders it uses on every call
type InstalledJavaHook = {
  hook: JavaHook;
  target: string; // e.g. `java.lang.Integer.reverse`
  inArgDecoders: ParamDecoder<Java.Wrapper>[];
  outArgDecoders: ParamDecoder<Java.Wrapper>[];
  retTypeDecoder?: Decoder<Java.Wrapper>;
  needsStackTrace: boolean;
  // java.lang.Class of JavaHook.inheritedBy, for isInstance(). A global reference, released once the hook is removed.
  receiverClass?: Java.Wrapper;
};

// `observers` run after the original method, e.g. JavaClassResolver's on new class loaders
// `barriers` run before the hooks and the original method, see holdBack()
// counts the calls in the dispatcher, see RetiredReplacements
// `target`: e.g. `java.lang.Integer.reverse` or `com.example.Foo.$init`
type HookedOverload = ReplacementCalls & {
  method: Java.Method;
  target: string;
  hooks: InstalledJavaHook[];
  observers: MethodObserver[];
  barriers: (() => void)[];
};

// what a hook captured before the original method ran
// `logTarget`: see callLogTarget()
// `decodeMs`: time spent decoding the `in` args, see FrookyAgent.addEventToLog()
type JavaHookCall = { installedHook: InstalledJavaHook; logTarget: string; stackTrace: HookStackTrace; decodedArgs: DecodedArgs; decodeMs: number };

// Resolves and installs hooks on Java methods.
export class AndroidHookManager extends HookManager<JavaHookDeclaration, JavaHook, Java.Wrapper> {
  private readonly classResolver: JavaClassResolver;

  constructor(platformStackTrace: PlatformStackTrace, frookyAgent: FrookyAgent) {
    super(JavaDecoderResolver, platformStackTrace, frookyAgent);
    this.classResolver = new JavaClassResolver(
      (method, methodName, observer) => this.observe(method, methodName, observer),
      () => Promise.resolve(this.frookyAgent.targetReady),
    );
  }
  // the hooks installed on an overload, keyed by its ArtMethod handle. Several configs can hook the same overload and
  // each records its own event per call, like several Interceptor listeners on a native function. frida-java-bridge
  // allows one replacement per method and keeps it on the Method wrapper, so one dispatcher per overload runs all of
  // its hooks, and the install and the revert go through the same wrapper.
  private readonly hookedOverloads = new Map<string, HookedOverload>();
  // the ClassFactory of every hooked class, see resolveClassMembers()
  private readonly preparedFactories = new Set<Java.ClassFactory>();
  private readonly retiredReplacements = new RetiredReplacements();
  // set by prepareDetach(), which leaves nothing hooked
  private detaching = false;

  // A hook on a class that isn't found yet is installed as soon as a class loader has it, before its code runs,
  // see JavaClassResolver. resolveHooks() resolves its promise afterwards, see registerHooks(). A wildcard javaClass
  // keeps matching classes, e.g. in class loaders the app creates later: their hooks are installed and go to
  // `laterHooks`. The lookup of a class stops once every declaration that waits for it is removed.
  async resolveHooks(
    inputHooks: JavaHookDeclaration[],
    source?: string,
    laterHooks?: LaterHooks<JavaHook[]>,
  ): Promise<Resolution<JavaHook[] | null>[]> {
    logger.info(
      `Resolving ${plural(inputHooks.length, "Java hook")} in ${plural(new Set(inputHooks.map((h) => h.javaClass)).size, "class", "classes")}${fromSource(source)}`,
    );

    // each class is looked up once, no matter how many hooks target it
    const hookIndicesByClass = new Map<string, number[]>();
    inputHooks.forEach((inputHook, i) => {
      const key = `${inputHook.javaClass} ${inputHook.classLoader ?? ""}`;
      hookIndicesByClass.set(key, [...(hookIndicesByClass.get(key) ?? []), i]);
    });

    const results: Resolution<JavaHook[] | null>[] = new Array(inputHooks.length);
    for (const hookIndices of hookIndicesByClass.values()) {
      const { javaClass, classLoader } = inputHooks[hookIndices[0]];
      const wanted = (i: number) => !laterHooks || laterHooks.wanted(i);
      const later: LaterClasses | undefined = laterHooks && {
        wanted: () => hookIndices.some(wanted),
        found: (javaClasses) => {
          for (const i of hookIndices.filter(wanted)) {
            const hooks = resolveMethodHooks(javaClasses, inputHooks[i]);
            if (!hooks) continue;
            this.registerHooks(hooks, source);
            laterHooks.add(i, hooks);
          }
        },
      };
      const lookup = this.classResolver.find(
        javaClass,
        classLoader,
        (javaClasses, installNow) =>
          hookIndices.map((i) => {
            // removed while it waited for the class
            if (!wanted(i)) return null;
            const hooks = resolveMethodHooks(javaClasses, inputHooks[i]);
            if (hooks && installNow) this.registerHooks(hooks, source);
            return hooks;
          }),
        later,
      );
      if (laterHooks) {
        const remaining = new Set(hookIndices);
        for (const i of hookIndices) {
          laterHooks.onRemoved(i, () => {
            remaining.delete(i);
            if (remaining.size === 0) lookup.cancel();
          });
        }
      }
      hookIndices.forEach((hookIndex, j) => (results[hookIndex] = mapResolution(lookup.resolution, (hooks) => hooks[j])));
    }
    return results;
  }

  // Runs `observer` after every call of `method`, next to the hooks installed on it. `methodName`: the name `method` was
  // looked up by, e.g. `$init`
  observe(method: Java.Method, methodName: string, observer: MethodObserver): void {
    const overload = this.hookedOverload(method, `${method.holder.$className}.${methodName}`);
    overload.observers = [...overload.observers, observer];
  }

  // Runs `wait` before every call of `method`, on the calling thread: the call goes on once it returns. Returns what
  // removes `wait` again, and unhooks the method if nothing else is installed on it.
  holdBack(method: Java.Method, methodName: string, wait: () => void): () => void {
    const key = method.handle.toString();
    const overload = this.hookedOverload(method, `${method.holder.$className}.${methodName}`);
    overload.barriers = [...overload.barriers, wait];
    return () => {
      if (this.hookedOverloads.get(key) !== overload) return;
      overload.barriers = overload.barriers.filter((barrier) => barrier !== wait);
      this.revertUnused(new Set([key]));
    };
  }

  // The HookedOverload of `method`, created and installed on first use. Throws if the method can't be hooked.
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
      // of an inherited method, e.g. `com.example.Headers.put`, hooked as `java.util.HashMap.put`
      const target = `${hookedClassName(hook)}.${hook.methodName}`;
      const installedHook = this.prepareHook(hook, target);

      let overload: HookedOverload;
      try {
        overload = this.hookedOverload(hook.method, `${hook.method.holder.$className}.${hook.methodName}`);
      } catch (e) {
        logger.warn(`Failed to hook ${target}: ${e}`);
        continue;
      }
      // copied on write: a call in progress keeps running the hooks it started with
      overload.hooks = [...overload.hooks, installedHook];
      logger.info(`Hooked ${target}(${hook.method.argumentTypes.map((t) => t.className ?? t.name).join(", ")})${fromSource(source)}`);
      const { callerFilter } = hook.hookSettings;
      if (callerFilter.length > 0) {
        logger.debug(`Caller filter on ${target}: records calls with a Java caller matching ${callerFilter.join(", ")}`);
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

  // Unhooks the overloads at `keys` that have no hooks, observers or barriers left, in reverse installation order (LIFO)
  // so methods sharing an ART trampoline unwind cleanly. One that fails to unhook stays hooked and registered, and the
  // hooks registered on it later run in its replacement.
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

  // A call that started before `installedHook` was removed can still check its receiverClass, see enterHook()
  private releaseReceiverClass(overload: HookedOverload, installedHook: InstalledJavaHook): void {
    const { receiverClass } = installedHook;
    if (receiverClass) this.retiredReplacements.releaseWhenIdle(overload, () => receiverClass.$dispose());
  }

  // Unhooks every overload, also the ones JavaClassResolver observes, and resolves once no thread can be inside their
  // replacements, or after DETACH_RELEASE_TIMEOUT_MS. Unloading the agent would free every replacement at once,
  // see RetiredReplacements. Hooks resolved afterwards aren't installed.
  async prepareDetach(): Promise<void> {
    this.detaching = true;
    // Revert in reverse installation order (LIFO) so methods sharing an ART trampoline unwind cleanly.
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

  // resolves the decoders once per hook, not per call
  private prepareHook(hook: JavaHook, target: string): InstalledJavaHook {
    const argDecoders = this.resolveArgDecoders(hook.params);
    let retTypeDecoder: Decoder<Java.Wrapper> | undefined;
    if (hook.method.returnType.className) {
      retTypeDecoder = this.resolveRetTypeDecoder({
        type: hook.method.returnType.className,
        declaringClass: hookedClassName(hook),
        settings: hook.retTypeSettings ?? hook.decoderSettings,
      });
    }
    if (hook.inheritedBy) this.prepareFactory(hook.inheritedBy);
    return {
      hook,
      target,
      inArgDecoders: argDecoders.in,
      outArgDecoders: argDecoders.out,
      retTypeDecoder,
      needsStackTrace: needsStackTrace(hook.hookSettings) || hook.hookSettings.callerFilter.length > 0,
      receiverClass: hook.inheritedBy ? Java.retain(hook.inheritedBy.class) : undefined,
    };
  }

  // Replaces the overload with dispatch(), counting the calls in it for RetiredReplacements
  private createDispatcher(overload: HookedOverload): Java.MethodImplementation {
    const hookManager = this;
    return countCalls(overload, function (this: Java.Wrapper, ...args: Java.Wrapper[]) {
      return hookManager.dispatch(overload, this, args);
    });
  }

  // Every hook decodes its `in` args, the original method runs once, then every hook that passed its filters decodes
  // its `out` args and return value and logs its event. A call made by hook code (see hookCodeGuard.ts) only runs the
  // original method and the observers.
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
      // detected once per call, and only for a hook that passed its receiverClass check
      let unsafeContext: UnsafeContext | undefined | null = null;
      const detectUnsafe = () => (unsafeContext === null ? (unsafeContext = detectUnsafeContext()) : unsafeContext);
      for (const installedHook of overload.hooks) {
        const call = this.enterHook(installedHook, instance, args, detectUnsafe);
        if (call) calls.push(call);
      }
    } finally {
      leaveHookCode(enterTid);
    }

    let returnValue;
    try {
      returnValue = overload.method.apply(instance, args);
    } catch (e) {
      // Methods throw as part of their normal work, e.g. Class.forName() for a class that doesn't exist: the call is
      // recorded with its exception, which the app handles itself.
      const throwTid = calls.length > 0 ? enterHookCode() : undefined;
      if (throwTid !== undefined) {
        try {
          for (const call of calls) this.leaveHook(call, instance, args, undefined, describeException(e));
        } finally {
          leaveHookCode(throwTid);
        }
      }
      throw e;
    }

    if (calls.length === 0 && overload.observers.length === 0) return returnValue;
    const leaveTid = enterHookCode();
    if (leaveTid === undefined) return returnValue;
    try {
      this.runObservers(overload, instance, args, returnValue);
      for (const call of calls) {
        this.leaveHook(call, instance, args, returnValue);
      }
    } finally {
      leaveHookCode(leaveTid);
    }
    return returnValue;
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

  // null if the call isn't on an instance of the hooked class, the callerFilter or an argFilter doesn't match, or
  // decoding fails
  private enterHook(
    installedHook: InstalledJavaHook,
    instance: Java.Wrapper,
    args: Java.Wrapper[],
    detectUnsafe: () => UnsafeContext | undefined,
  ): JavaHookCall | null {
    const { hook, target, inArgDecoders, receiverClass } = installedHook;
    // Before the stack trace and the decoders: an inherited method runs for the objects of every other subclass too.
    // enterHookCode() is already active, so hooked Class methods run without re-entering hook dispatch.
    if (receiverClass && !receiverClass.isInstance(instance)) {
      countFilteredCall(hook);
      return null;
    }
    let stackTrace: HookStackTrace;
    try {
      const unsafeContext = installedHook.needsStackTrace ? detectUnsafe() : undefined;
      stackTrace = this.stackTrace.build(hook.hookSettings, { unsafeContext, filterCallers: true });
    } catch (e) {
      this.reportHookError(hook, e, `Failed to build the stack trace of ${target}`);
      return null;
    }

    const logTarget = this.callLogTarget(target);
    const decodedArgs: DecodedArgs = { in: [], out: [] };
    const decodeStart = Date.now();
    if (inArgDecoders.length > 0) {
      try {
        decodedArgs.in = this.decodeArgs(args, inArgDecoders, logTarget);
      } catch (e) {
        this.reportHookError(hook, e, `Decoder error during 'onEnter' argument decoding of ${target}`);
        return null;
      }
    }
    return { installedHook, logTarget, stackTrace, decodedArgs, decodeMs: Date.now() - decodeStart };
  }

  // `exception`: what the method threw. It has no return value then, and its `out` parameters aren't decoded.
  private leaveHook(call: JavaHookCall, instance: Java.Wrapper, args: Java.Wrapper[], returnValue: any, exception?: string): void {
    const { hook, target, outArgDecoders, retTypeDecoder } = call.installedHook;
    const { decodedArgs, logTarget } = call;
    if (exception !== undefined) {
      const methodType = this.methodTypeOf(hook);
      const hashCode = methodType === "instance" ? javaIdentityHashCode(instance) : undefined;
      const event = new JavaHookEvent(hook, methodType, hashCode, decodedArgs, undefined, call.stackTrace);
      event.exception = exception;
      this.frookyAgent.addEventToLog(event, hook, call.decodeMs);
      return;
    }
    const decodeStart = Date.now();
    // first, as `out` parameters with `length: $ret` need it
    let decodedRetValue: DecodedValue | undefined;
    if (retTypeDecoder) {
      try {
        decodedRetValue = this.decodeValue(retTypeDecoder, returnValue, this.returnValueTarget(logTarget));
      } catch (e) {
        logger.error(`Decoder error during return value decoding of ${target}: ${e}`);
        return;
      }
    }

    if (outArgDecoders.length > 0) {
      try {
        decodedArgs.out = this.decodeArgs(args, outArgDecoders, logTarget, decodedRetValue);
      } catch (e) {
        this.reportHookError(hook, e, `Decoder error during 'onLeave' argument decoding of ${target}`);
        return;
      }
    }
    const decodeMs = call.decodeMs + Date.now() - decodeStart;

    const methodType = this.methodTypeOf(hook);
    const hashCode = methodType === "instance" ? javaIdentityHashCode(instance) : undefined;
    this.frookyAgent.addEventToLog(new JavaHookEvent(hook, methodType, hashCode, decodedArgs, decodedRetValue, call.stackTrace), hook, decodeMs);
  }

  private methodTypeOf(hook: JavaHook): MethodType {
    return hook.method.type === Java.MethodType.Static ? "static" : "instance";
  }
}
