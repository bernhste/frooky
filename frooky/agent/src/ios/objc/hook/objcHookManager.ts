import ObjC from "frida-objc-bridge";
import { FrookyAgent } from "../../../FrookyAgent";
import { findCachedModuleByAddress } from "../../../native/cachedModuleMap";
import { FunctionHook, FunctionListeners, NativeFiltering } from "../../../native/hook/functionListeners";
import { collectArgs, planArgSlots, planFloatRetTypeSlot, readFloatArgBits } from "../../../native/hook/nativeFloatArgs";
import { HookedCodeIndex, HookedCodeRange } from "../../../native/hook/hookedCodeIndex";
import { INTERCEPTOR_PATCH_BYTES } from "../../../native/hook/nativeHook";
import { addressHashCode } from "../../../native/hook/nativeHookEvent";
import { NativeCallerFilter } from "../../../native/nativeCallerFilter";
import { detectUnsafeContext } from "../../../native/unsafeContext";
import { Decoder } from "../../../shared/decoders/baseDecoder";
import { Param } from "../../../shared/decoders/decodable";
import { DecodedValue } from "../../../shared/decoders/decodedValue";
import { countFilteredCall } from "../../../shared/hook/hook";
import { enterHookCode, leaveHookCode } from "../../../shared/hook/hookCodeGuard";
import { ObjcHookDeclaration } from "../../../shared/hook/hookDeclaration";
import { DecodedArgs, HookManager, LaterHooks, ParamDecoder, Resolution } from "../../../shared/hook/hookManager";
import { parseObjcMethodName } from "../../../shared/inputParsing/inputObjcHookCollection";
import { logger } from "../../../shared/logger";
import { EMPTY_STACK_TRACE, HookStackTrace, needsStackTrace, PlatformStackTrace } from "../../../shared/platformStackTrace";
import { fromSource, namePatternToRegExp, plural } from "../../../shared/utils";
import { lookUpTypes } from "../../typeLookup";
import { ObjcDecoderResolver } from "../decoders/objcDecoderResolver";
import { ownMethodsByImplementation } from "../objcMethodImplementations";
import { loadedSubclasses, subclassesOverriding } from "../objcSubclasses";
import { parseObjcMethodEncoding } from "../objcTypeEncoding";
import { argSlotType, objcValueKind } from "../objcTypes";
import { describeObjcHook, ObjcHook } from "./objcHook";
import { ObjcHookEvent } from "./objcHookEvent";
import { canSwizzleObjcMethod, ObjcSwizzler, SwizzledObjcHook } from "./objcSwizzle";

// How long prepareDetach() waits for the threads inside the callbacks of restored swizzles
const DETACH_RELEASE_TIMEOUT_MS = 3000;

// How a method is hooked. `auto`: with the Interceptor where it can patch the implementation, else swizzled;
// `swizzle`: every method that can be swizzled is, e.g. to test the swizzled path where the Interceptor works.
export type ObjcHookMechanism = "auto" | "swizzle";

export type ObjcHookOptions = {
  mechanism?: ObjcHookMechanism;
  // Process.codeSigningPolicy by default
  codeSigningPolicy?: CodeSigningPolicy;
  // Interceptor.attach() by default. With another, callerFilters are checked in JavaScript: a NativeFilteredListener
  // attaches with the Interceptor itself.
  attach?: (address: NativePointer, callbacks: InvocationListenerCallbacks) => InvocationListener;
};

// `self` and `_cmd` take the first two argument registers of every method implementation
const IMPLICIT_ARG_COUNT = 2;

// The bytes at the start of a swizzle's NativeCallback that count as the hook for the crash reporter: a jump into a
// callback that was released faults there
const SWIZZLE_CALLBACK_ENTRY_BYTES = 16;

// A registered hook with what it uses on every call, resolved once
type InstalledObjcHook = FunctionHook<InvocationArguments, InvocationReturnValue, ObjcHookCall> &
  SwizzledObjcHook<ObjcHookCall> & {
    hook: ObjcHook;
    target: string;
    inArgDecoders: ParamDecoder<NativePointer>[];
    outArgDecoders: ParamDecoder<NativePointer>[];
    retTypeDecoder?: Decoder<NativePointer>;
    callerFilter?: NativeCallerFilter;
    swizzled: boolean;
    // the arguments `enter` reads from `args`: self, _cmd and those in general-purpose registers
    argCount: number;
    // whether `enter` or `leave` reads a float or double from the FP registers of the CPU context
    readsFpRegisters: boolean;
  };

// The Interceptor hooks whose callerFilters can be checked in native code, see FunctionListeners
const OBJC_NATIVE_FILTERING: NativeFiltering<InstalledObjcHook> = {
  jsListenerReason: (installedHook) => (installedHook.needsStackTrace ? "a hook records stack traces" : undefined),
  argCount: (installedHook) => installedHook.argCount,
  readsRegisters: (installedHook) => installedHook.readsFpRegisters,
  statsHook: (installedHook) => installedHook.hook,
  describe: (installedHook) => installedHook.target,
};

// What a hook captured in onEnter, kept on Frida's per-call InvocationContext
type ObjcHookCall = {
  logTarget: string;
  self: NativePointer;
  // the arguments for `out` params, as InvocationArguments is only valid during onEnter
  args: NativePointer[];
  argsIn: DecodedValue[];
  stackTrace: HookStackTrace;
  decodeMs: number;
};

// Whether a value of `type` is passed in an FP register (float, double) rather than a general-purpose one
function inFloatRegister(type: string): boolean {
  return argSlotType(type) !== "void *";
}

// Every loaded class whose name `pattern` matches, by name. When `addedModules` is given, only classes owned by those
// modules are enumerated; otherwise `loadedClassNames` (shared across patterns in one pass) is used.
function loadedClassesMatching(pattern: RegExp, loadedClassNames?: string[], addedModules?: readonly Module[]): Map<string, ObjC.Object> {
  const classes = new Map<string, ObjC.Object>();
  let names: string[];
  if (addedModules && addedModules.length > 0) {
    const addedPaths = new Set(addedModules.map((m) => m.path));
    const owned = ObjC.enumerateLoadedClassesSync({ ownedBy: new ModuleMap((m) => addedPaths.has(m.path)) });
    names = Object.values(owned).flat();
  } else if (loadedClassNames) {
    names = loadedClassNames;
  } else {
    names = Object.values(ObjC.enumerateLoadedClassesSync()).flat();
  }
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    if (!pattern.test(name)) continue;
    const objcClass = ObjC.classes[name];
    if (objcClass) classes.set(name, objcClass);
  }
  return classes;
}

// Whether `cls` implements `sel` itself (not inherited from a superclass)
function implementsOwnSelector(cls: NativePointer, sel: NativePointer): boolean {
  const api = ObjC.api;
  const method: NativePointer = api.class_getInstanceMethod(cls, sel);
  if (method.isNull()) return false;
  const superCls: NativePointer = api.class_getSuperclass(cls);
  if (superCls.isNull()) return true;
  return !method.equals(api.class_getInstanceMethod(superCls, sel));
}

// Hooks the implementations (IMP) of Objective-C methods with the Interceptor, or swizzles the method where the
// Interceptor can't patch its implementation. The ObjC bridge looks up classes and methods and reads objects; the
// decoders work on the raw argument registers.
export class ObjcHookManager extends HookManager<ObjcHookDeclaration, ObjcHook, NativePointer> {
  private readonly installedHooks = new Map<ObjcHook, InstalledObjcHook>();
  private readonly hookIndex = new HookedCodeIndex<ObjcHook>();
  // several declarations can hook the same implementation
  private readonly listeners: FunctionListeners<InvocationArguments, InvocationReturnValue, InstalledObjcHook>;
  private readonly swizzler = new ObjcSwizzler<ObjcHookCall>();
  private readonly mechanism: ObjcHookMechanism;
  private readonly codeSigningPolicy: CodeSigningPolicy;
  // paths of the modules where the Interceptor failed to patch an implementation, e.g. the dyld shared cache with
  // Frida Gadget on a jailed device: their other methods are swizzled without trying it again
  private readonly unpatchableModules = new Set<string>();

  constructor(platformStackTrace: PlatformStackTrace, frookyAgent: FrookyAgent, options: ObjcHookOptions = {}) {
    super(ObjcDecoderResolver, platformStackTrace, frookyAgent);
    this.mechanism = options.mechanism ?? "auto";
    this.codeSigningPolicy = options.codeSigningPolicy ?? Process.codeSigningPolicy;
    const attach = options.attach ?? ((address, callbacks) => Interceptor.attach(address, callbacks));
    this.listeners = new FunctionListeners(
      (address, callbacks) => attach(address, callbacks as InvocationListenerCallbacks),
      options.attach ? undefined : OBJC_NATIVE_FILTERING,
    );
  }

  // A class that isn't loaded yet is looked up again whenever a module loads. A class name pattern keeps matching
  // classes that load later: their hooks go to `laterHooks`.
  async resolveHooks(
    inputHooks: ObjcHookDeclaration[],
    source?: string,
    laterHooks?: LaterHooks<ObjcHook[]>,
  ): Promise<Resolution<ObjcHook[] | null>[]> {
    logger.info(
      `Resolving ${plural(inputHooks.length, "Objective-C hook")} in ${plural(new Set(inputHooks.map((h) => h.objcClass)).size, "class", "classes")}${fromSource(source)}`,
    );

    // each class is looked up once, no matter how many hooks target it, and once more with its subclasses
    const indicesByLookup = new Map<string, number[]>();
    inputHooks.forEach((inputHook, i) => {
      const key = `${inputHook.objcClass}${inputHook.includeSubclasses ? " with subclasses" : ""}`;
      let list = indicesByLookup.get(key);
      if (!list) {
        list = [];
        indicesByLookup.set(key, list);
      }
      list.push(i);
    });

    // shared per-class method map and loaded class name snapshot across declarations resolved in this pass
    const ownMethodsCache = new Map<string, Map<string, string[]>>();
    let loadedClassNames: string[] | undefined;

    const results: Resolution<ObjcHook[] | null>[] = new Array(inputHooks.length);
    for (const indices of indicesByLookup.values()) {
      const { objcClass: className, includeSubclasses = false } = inputHooks[indices[0]];
      const pattern = className.includes("*") ? namePatternToRegExp(className) : undefined;
      const findClasses = (addedModules?: readonly Module[]): Map<string, ObjC.Object> => {
        if (pattern) {
          if (!addedModules) loadedClassNames ??= Object.values(ObjC.enumerateLoadedClassesSync()).flat();
          return loadedClassesMatching(pattern, loadedClassNames, addedModules);
        }
        const objcClass = ObjC.classes[className];
        return objcClass ? new Map([[className, objcClass]]) : new Map();
      };
      const resolutions = lookUpTypes<ObjC.Object, ObjcHook>({
        indices,
        // subclasses that load later are hooked like the classes of a pattern
        isPattern: pattern !== undefined || includeSubclasses,
        find: (addedModules) => {
          const classes = findClasses(addedModules);
          if (!includeSubclasses) return classes;
          const withSubclasses = new Map(classes);
          for (const objcClass of classes.values()) {
            for (const [name, subclass] of loadedSubclasses(objcClass)) withSubclasses.set(name, subclass);
          }
          return withSubclasses;
        },
        hooksFor: (index, classes) => {
          const hooks = classes.flatMap((objcClass) => this.resolveMethods(objcClass, inputHooks[index]));
          if (hooks.length === 0) logger.warn(`No class matching '${className}' implements ${inputHooks[index].method}${fromSource(source)}`);
          if (!pattern && !includeSubclasses) this.warnAboutOverridingSubclasses(classes, hooks, source);
          this.warnAboutSharedImplementations(classes, hooks, ownMethodsCache, source);
          return hooks.length > 0 ? hooks : null;
        },
        install: (hooks) => this.registerHooks(hooks, source),
        laterHooks,
      });
      indices.forEach((index, i) => (results[index] = resolutions[i]));
    }
    return results;
  }

  // Tells, once per hook, that subclasses implement the hooked method themselves, as their calls aren't recorded, e.g.
  // the private subclasses of a class cluster like `NSData`
  private warnAboutOverridingSubclasses(classes: ObjC.Object[], hooks: ObjcHook[], source?: string): void {
    for (const objcClass of classes) {
      for (const hook of hooks.filter((h) => h.objcClass === objcClass.$className)) {
        const kind = hook.methodType === "class" ? "+" : "-";
        const overriding = subclassesOverriding(objcClass, kind, hook.selector, hook.implementation);
        if (overriding.length === 0) continue;
        const examples = overriding.slice(0, 3).join(", ") + (overriding.length > 3 ? ", ..." : "");
        logger.warn(
          `${plural(overriding.length, "loaded subclass", "loaded subclasses")} of ${hook.objcClass} ${overriding.length === 1 ? "implements" : "implement"} ${describeObjcHook(hook)} themselves (${examples}), so their calls aren't recorded: set 'includeSubclasses: true' on the collection to hook them too${fromSource(source)}`,
        );
      }
    }
  }

  // Tells, once per hooked implementation, that other methods of its class share it, e.g. as the linker of a release
  // build folds methods of the same machine code into one: the Interceptor hooks the code, so a hook records their
  // calls too, as calls of its own method. Methods of other classes may share it too; frooky doesn't look for them.
  private warnAboutSharedImplementations(
    classes: ObjC.Object[],
    hooks: ObjcHook[],
    ownMethodsCache: Map<string, Map<string, string[]>>,
    source?: string,
  ): void {
    for (const objcClass of classes) {
      const classHooks = hooks.filter((h) => h.objcClass === objcClass.$className);
      if (classHooks.length === 0) continue;
      const hookedByImplementation = new Map<string, string[]>();
      for (const hook of classHooks) {
        const address = hook.implementation.strip().toString();
        const method = `${hook.methodType === "class" ? "+" : "-"}${hook.selector}`;
        let list = hookedByImplementation.get(address);
        if (!list) {
          list = [];
          hookedByImplementation.set(address, list);
        }
        list.push(method);
      }
      const classKey = objcClass.handle.toString();
      let methodsByImplementation = ownMethodsCache.get(classKey);
      if (!methodsByImplementation) {
        methodsByImplementation = ownMethodsByImplementation(objcClass);
        ownMethodsCache.set(classKey, methodsByImplementation);
      }
      for (const [address, hooked] of hookedByImplementation) {
        const sharing = methodsByImplementation.get(address) ?? [];
        if (sharing.length < 2) continue;
        const examples = sharing.slice(0, 5).join(", ") + (sharing.length > 5 ? ", ..." : "");
        const recording =
          hooked.length === 1
            ? `the hook of ${hooked[0]} records the calls of all of them as its own`
            : `the hooks of ${hooked.join(", ")} each record the calls of all of them as their own`;
        logger.warn(
          `${sharing.length} methods of ${objcClass.$className} share one implementation (${examples}), as a release build folds methods of the same machine code into one: ${recording}${fromSource(source)}`,
        );
      }
    }
  }

  // The methods `objcClass` implements itself for a declaration, e.g. both `-init` and `+init` for `init`
  private resolveMethods(objcClass: ObjC.Object, inputHook: ObjcHookDeclaration): ObjcHook[] {
    const { kind, selector } = parseObjcMethodName(inputHook.method);
    const pattern = selector.includes("*") ? namePatternToRegExp(selector) : undefined;
    let methodNames: string[];
    if (pattern) {
      methodNames = objcClass.$ownMethods.filter((name: string) => {
        const ownSelector = name.slice(2);
        return (!kind || name[0] === kind) && pattern.test(ownSelector);
      });
    } else {
      const sel = ObjC.api.sel_registerName(Memory.allocUtf8String(selector));
      methodNames = [];
      if ((!kind || kind === "-") && implementsOwnSelector(objcClass.handle, sel)) methodNames.push(`- ${selector}`);
      if ((!kind || kind === "+") && implementsOwnSelector(ObjC.api.object_getClass(objcClass.handle), sel)) methodNames.push(`+ ${selector}`);
    }

    const hooks: ObjcHook[] = [];
    for (const methodName of methodNames) {
      try {
        hooks.push(this.resolveMethod(objcClass, methodName, inputHook));
      } catch (e) {
        logger.warn(`Skipping hook for '${methodName}' of class '${objcClass.$className}': ${e instanceof Error ? e.message : e}`);
      }
    }
    return hooks;
  }

  // `methodName` as the ObjC bridge names it, e.g. `- setObject:forKey:`
  private resolveMethod(objcClass: ObjC.Object, methodName: string, inputHook: ObjcHookDeclaration): ObjcHook {
    const method: ObjC.ObjectMethod = objcClass[methodName];
    const signature = parseObjcMethodEncoding(method.types);
    const objcClassName = objcClass.$className;
    const { decoderSettings } = inputHook;

    let params: Param[];
    if (inputHook.params) {
      if (inputHook.params.length !== signature.argTypes.length) {
        throw new Error(
          `${plural(inputHook.params.length, "param")} declared, but the method takes ${signature.argTypes.length} (without self and _cmd)`,
        );
      }
      params = inputHook.params.map((param) => ({ ...param, declaringClass: objcClassName }));
      const kind = methodName[0] === "+" ? "+" : "-";
      params.forEach((param, i) => {
        const encodedType = signature.argTypes[i];
        if (inFloatRegister(param.type) === inFloatRegister(encodedType)) return;
        const register = inFloatRegister(encodedType) ? "a floating-point" : "a general-purpose";
        logger.warn(
          `Param ${i + 1}${param.name ? ` '${param.name}'` : ""} of ${kind}[${objcClassName} ${methodName.slice(2)}] is declared as '${param.type}', but the method takes '${encodedType}', which is passed in ${register} register: frooky reads it from there and decodes it as '${param.type}'`,
        );
      });
    } else {
      params = signature.argTypes.map((type) => ({ type, direction: "in", declaringClass: objcClassName, settings: decoderSettings }));
    }

    return {
      objcClass: objcClassName,
      selector: methodName.slice(2),
      methodType: methodName[0] === "+" ? "class" : "instance",
      implementation: method.implementation,
      methodHandle: method.handle,
      params,
      encodedArgTypes: signature.argTypes,
      encodedReturnType: signature.returnType,
      ...(signature.returnType !== "void" && {
        returns: { type: signature.returnType, declaringClass: objcClassName, settings: inputHook.returns ?? decoderSettings },
      }),
      hookSettings: inputHook.hookSettings,
      decoderSettings,
    };
  }

  registerHooks(hooks: ObjcHook[], source?: string): number {
    let countSuccessfulHooks = 0;
    for (const hook of hooks) {
      if (this.installedHooks.has(hook)) {
        countSuccessfulHooks++;
        continue;
      }
      const target = describeObjcHook(hook);
      try {
        this.install(hook, target);
      } catch (e) {
        logger.warn(`Failed to hook ${target}: ${e}`);
        continue;
      }
      logger.info(`Hooked ${target}${fromSource(source)}`);
      countSuccessfulHooks++;
    }
    return countSuccessfulHooks;
  }

  unregisterHooks(hooks: ObjcHook[]): void {
    for (const hook of hooks) {
      const installedHook = this.installedHooks.get(hook);
      if (!installedHook) continue;
      if (installedHook.swizzled && hook.methodHandle) {
        this.swizzler.remove(hook.methodHandle, installedHook);
      } else {
        this.listeners.remove(hook.implementation, installedHook);
      }
      installedHook.callerFilter?.dispose();
      this.installedHooks.delete(hook);
      this.hookIndex.delete(hook);
    }
  }

  // The implementation's module, and the bytes the Interceptor patched or the entry of the swizzle's callback. The
  // original implementation of a swizzled method runs below its callback, in the module.
  crashHookLookup(): HookedCodeIndex<ObjcHook> {
    return this.hookIndex;
  }

  // Restores the original implementation of every swizzled method and resolves once no thread can be inside their
  // callbacks, or after DETACH_RELEASE_TIMEOUT_MS: unloading the agent frees the callbacks a swizzled method points
  // to. Methods aren't swizzled afterwards. Frida detaches the Interceptor listeners itself when the agent unloads.
  async prepareDetach(): Promise<void> {
    if (!(await this.swizzler.restoreAll(DETACH_RELEASE_TIMEOUT_MS))) {
      logger.warn(
        `${plural(this.swizzler.retiredCount, "restored Objective-C method")} still in use after ${DETACH_RELEASE_TIMEOUT_MS} ms, the app may crash when frooky detaches`,
      );
    }
  }

  describeInstalledHook(hook: ObjcHook): string | undefined {
    return this.installedHooks.get(hook)?.target;
  }

  otherHooksOnSameFunction(hook: ObjcHook): ObjcHook[] {
    const installedHook = this.installedHooks.get(hook);
    const same =
      installedHook?.swizzled && hook.methodHandle ? this.swizzler.hooksAt(hook.methodHandle) : this.listeners.hooksAt(hook.implementation);
    return same.map((other) => other.hook).filter((other) => other !== hook);
  }

  private install(hook: ObjcHook, target: string): void {
    const argDecoders = this.resolveArgDecoders(hook.params);
    const retTypeDecoder = hook.returns ? this.resolveRetTypeDecoder(hook.returns) : undefined;
    const { callerFilter } = hook.hookSettings;
    const installedHook = this.createCallbacks({
      hook,
      target,
      inArgDecoders: argDecoders.in,
      outArgDecoders: argDecoders.out,
      retTypeDecoder,
      callerFilter: callerFilter.length > 0 ? new NativeCallerFilter(callerFilter, target) : undefined,
      swizzled: false,
      needsStackTrace: needsStackTrace(hook.hookSettings),
      maxStackFrames: hook.hookSettings.maxStackFrames,
    });
    try {
      installedHook.swizzled = this.addHook(installedHook, target);
    } catch (e) {
      installedHook.callerFilter?.dispose();
      throw e;
    }
    this.installedHooks.set(hook, installedHook);
    const callback = installedHook.swizzled && hook.methodHandle ? this.swizzler.callbackAt(hook.methodHandle) : undefined;
    const range: HookedCodeRange = callback
      ? { start: callback, size: SWIZZLE_CALLBACK_ENTRY_BYTES }
      : { start: hook.implementation, size: INTERCEPTOR_PATCH_BYTES };
    this.hookIndex.add(hook, { description: target, address: hook.implementation, ranges: [range] });
    if (installedHook.callerFilter) logger.debug(installedHook.callerFilter.describe());
  }

  // Adds the hook to its method's swizzle or to its implementation's Interceptor listener and returns whether it is
  // swizzled: the Interceptor where it can patch the implementation, a swizzle where it can't. The first hook of an
  // implementation decides for the later ones and logs the choice. Throws if neither works.
  private addHook(installedHook: InstalledObjcHook, target: string): boolean {
    const { hook } = installedHook;
    const { methodHandle, implementation } = hook;
    if (methodHandle !== undefined && this.swizzler.hooksAt(methodHandle).length > 0) {
      this.swizzler.add(methodHandle, implementation, hook.encodedArgTypes, hook.encodedReturnType, installedHook);
      return true;
    }
    const first = this.listeners.hooksAt(implementation).length === 0;
    const swizzle = (reason: string): true => {
      this.swizzler.add(methodHandle!, implementation, hook.encodedArgTypes, hook.encodedReturnType, installedHook);
      logger.debug(`${target}: swizzled, as ${reason}`);
      return true;
    };
    const swizzlable = first && methodHandle !== undefined && canSwizzleObjcMethod(hook.encodedArgTypes, hook.encodedReturnType);
    if (swizzlable) {
      const reason = this.swizzleReason(implementation);
      if (reason !== undefined) return swizzle(reason);
    }
    try {
      this.listeners.add(implementation, installedHook);
    } catch (e) {
      if (!swizzlable) throw e;
      const module = findCachedModuleByAddress(implementation.strip());
      if (module) this.unpatchableModules.add(module.path);
      return swizzle(`the Interceptor can't patch its implementation: ${e instanceof Error ? e.message : e}`);
    }
    if (first) {
      const why = methodHandle === undefined || swizzlable ? "" : ", as a swizzle can't pass on a struct, union or array by value";
      logger.debug(`${target}: hooked with the Interceptor${why}`);
    }
    return false;
  }

  // Why a method is swizzled without trying the Interceptor, or undefined to try it first
  private swizzleReason(implementation: NativePointer): string | undefined {
    if (this.mechanism === "swizzle") return "swizzling is forced";
    if (this.codeSigningPolicy === "required") return "code signing is required, where the Interceptor is unavailable";
    const module = findCachedModuleByAddress(implementation.strip());
    if (module && this.unpatchableModules.has(module.path)) return `the Interceptor failed to patch an implementation in ${module.name}`;
    return undefined;
  }

  // The hook's part of its implementation's listener. A void method without `out` parameters records on enter.
  private createCallbacks(
    installedHook: Omit<InstalledObjcHook, "enter" | "leave" | "enterSwizzled" | "leaveSwizzled" | "argCount" | "readsFpRegisters">,
  ): InstalledObjcHook {
    const hookManager = this;
    const { hook, target } = installedHook;
    // The registers come from the type encoding, the decoders from the declared params. After a struct passed by value,
    // the registers of the arguments can't be told from the type encoding, so those arguments are left undecoded.
    const firstStruct = hook.encodedArgTypes.findIndex((type) => objcValueKind(type).kind === "unsupported");
    const decodedParamCount = firstStruct === -1 ? hook.encodedArgTypes.length : firstStruct;
    const argSlots = planArgSlots(hook.encodedArgTypes.slice(0, decodedParamCount).map((type) => ({ type: argSlotType(type) })));
    const intArgCount = argSlots.filter((slot) => slot.kind === "int").length;
    const floatRetSlot = planFloatRetTypeSlot({ type: argSlotType(hook.encodedReturnType) });
    const recordsStackTrace = needsStackTrace(hook.hookSettings);
    const needsArgs = installedHook.inArgDecoders.length > 0 || installedHook.outArgDecoders.length > 0;
    const recordsOnLeave = installedHook.retTypeDecoder !== undefined || installedHook.outArgDecoders.length > 0;

    const enter = (context: InvocationContext, args: InvocationArguments): ObjcHookCall | undefined => {
      if (installedHook.callerFilter && !installedHook.callerFilter.matches(context.returnAddress)) {
        countFilteredCall(hook);
        return undefined;
      }
      const tid = enterHookCode();
      if (tid === undefined) return undefined;
      try {
        let methodArgs: NativePointer[] = [];
        if (needsArgs) {
          const intArgs: NativePointer[] = new Array(intArgCount);
          for (let i = 0; i < intArgCount; i++) intArgs[i] = args[IMPLICIT_ARG_COUNT + i];
          methodArgs = collectArgs(intArgs, context.context, argSlots);
          // the undecoded arguments behind a struct, so their decoders get a value
          for (let i = decodedParamCount; i < hook.params.length; i++) methodArgs.push(ptr(0));
        }

        const stackTrace = recordsStackTrace
          ? hookManager.stackTrace.build(hook.hookSettings, {
              ctx: context.context,
              unsafeContext: detectUnsafeContext(context.context),
              filterCallers: false,
            })
          : EMPTY_STACK_TRACE;
        const logTarget = hookManager.callLogTarget(target);
        const decodeStart = Date.now();
        const argsIn = installedHook.inArgDecoders.length > 0 ? hookManager.decodeArgs(methodArgs, installedHook.inArgDecoders, logTarget) : [];
        const call: ObjcHookCall = { logTarget, self: args[0], args: methodArgs, argsIn, stackTrace, decodeMs: Date.now() - decodeStart };
        if (recordsOnLeave) return call;
        hookManager.leave(installedHook, call, NULL);
      } catch (e) {
        hookManager.reportHookError(hook, e, `Decoder error during 'onEnter' argument decoding of ${target}`);
      } finally {
        leaveHookCode(tid);
      }
      return undefined;
    };

    const leave = (context: InvocationContext, returnValue: InvocationReturnValue, call: ObjcHookCall) => {
      const tid = enterHookCode();
      if (tid === undefined) return;
      try {
        hookManager.leave(installedHook, call, floatRetSlot ? (readFloatArgBits(context.context, floatRetSlot) ?? ptr(0)) : returnValue);
      } finally {
        leaveHookCode(tid);
      }
    };

    return {
      ...installedHook,
      argCount: needsArgs ? IMPLICIT_ARG_COUNT + intArgCount : 1,
      readsFpRegisters: (needsArgs && intArgCount < argSlots.length) || (recordsOnLeave && floatRetSlot !== undefined),
      enter,
      ...(recordsOnLeave && { leave }),
      enterSwizzled(self, methodArgs, stackTrace) {
        try {
          const logTarget = hookManager.callLogTarget(target);
          const decodeStart = Date.now();
          const argsIn = installedHook.inArgDecoders.length > 0 ? hookManager.decodeArgs(methodArgs, installedHook.inArgDecoders, logTarget) : [];
          const call: ObjcHookCall = { logTarget, self, args: methodArgs, argsIn, stackTrace, decodeMs: Date.now() - decodeStart };
          if (recordsOnLeave) return call;
          hookManager.leave(installedHook, call, NULL);
        } catch (e) {
          hookManager.reportHookError(hook, e, `Decoder error during 'onEnter' argument decoding of ${target}`);
        }
        return undefined;
      },
      leaveSwizzled(returnValue, call) {
        hookManager.leave(installedHook, call, returnValue);
      },
    };
  }

  private leave(
    installedHook: Omit<InstalledObjcHook, "enter" | "leave" | "enterSwizzled" | "leaveSwizzled" | "argCount" | "readsFpRegisters">,
    call: ObjcHookCall,
    returnValue: NativePointer,
  ): void {
    const { hook, target, outArgDecoders, retTypeDecoder } = installedHook;
    const decodeStart = Date.now();
    // first, as `out` parameters with `length: $ret` need it
    let decodedRetValue: DecodedValue | undefined;
    if (retTypeDecoder) {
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
    const hashCode = hook.methodType === "instance" ? addressHashCode(call.self) : undefined;
    const event = new ObjcHookEvent(hook, hashCode, decodedArgs, decodedRetValue, call.stackTrace);
    this.frookyAgent.addEventToLog(event, hook, call.decodeMs + Date.now() - decodeStart);
  }
}
