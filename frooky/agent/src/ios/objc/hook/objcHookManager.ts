import ObjC from "frida-objc-bridge";
import { FrookyAgent } from "../../../FrookyAgent";
import { moduleRegistry } from "../../../gum/moduleRegistry";
import { FunctionHook, FunctionListeners, NativeFiltering } from "../../../gum/functionListeners";
import { HookedCodeIndex, HookedCodeRange, INTERCEPTOR_PATCH_BYTES } from "../../../gum/hookedCodeIndex";
import { collectArgs, NativeArgSlot, planFloatRetTypeSlot, readFloatArgBits } from "../../../gum/nativeFloatArgs";
import { NativeCallerFilter } from "../../../gum/nativeCallerFilter";
import { detectUnsafeContext } from "../../../gum/unsafeContext";
import { Decoder } from "../../../shared/decoders/baseDecoder";
import { Decodable, Param } from "../../../shared/decoders/decodable";
import { DecodedValue } from "../../../shared/decoders/decodedValue";
import { countFilteredCall } from "../../../shared/hook/hook";
import { enterHookCode, leaveHookCode } from "../../../shared/hook/hookCodeGuard";
import { ObjcHookDeclaration } from "../../../shared/hook/hookDeclaration";
import { DecodedArgs, HookManager, LaterHooks, ParamDecoder, Resolution } from "../../../shared/hook/hookManager";
import { parseObjcMethodName } from "../../../shared/inputParsing/inputObjcHookCollection";
import { logger } from "../../../shared/logger";
import { EMPTY_STACK_TRACE, HookStackTrace, needsStackTrace, PlatformStackTrace } from "../../../shared/platformStackTrace";
import { addressHashCode, compileNamePattern, fromSource, NamePattern, plural } from "../../../shared/utils";
import { isInApp } from "../../appBundle";
import { lookUpTypes } from "../../typeLookup";
import { ObjcDecoderResolver } from "../decoders/objcDecoderResolver";
import { ObjcUnsupportedDecoder } from "../decoders/objcObjectDecoder";
import { loadedObjcClassNames, objcClassNamesInModules } from "../objcClasses";
import { ownMethodsByImplementation } from "../objcMethodImplementations";
import { loadedSubclasses, subclassesOverriding } from "../objcSubclasses";
import { ObjcStructDecoder } from "../decoders/objcStructDecoder";
import { ArgPlace, argCountOf, planArgPlaces, readReturnedStruct, readsRegisters, readStructArg, returnsInMemory } from "../objcStructs";
import { parseObjcMethodEncoding, StructLayout } from "../objcTypeEncoding";
import { argSlotType } from "../objcTypes";
import { describeObjcHook, ObjcHook } from "./objcHook";
import { ObjcHookEvent } from "./objcHookEvent";
import { ObjcSwizzler, SwizzledObjcHook, swizzleCallTypes } from "./objcSwizzle";
import { SetNotSupported } from "../../../shared/hook/setValue";
import { writeArgSlot, writeFloatRegister } from "../../../native/hook/nativeSetValue";
import { objcSetBits, objcSetSource, ObjcSetSource, ObjcSetValue, objcSwizzleValue } from "./objcSetValue";

const DETACH_RELEASE_TIMEOUT_MS = 3000;

// `auto` uses Interceptor where patching works and falls back to swizzling; `swizzle` forces swizzling where supported.
export type ObjcHookMechanism = "auto" | "swizzle";

export type ObjcHookOptions = {
  mechanism?: ObjcHookMechanism;
  codeSigningPolicy?: CodeSigningPolicy;
  // Custom attach functions fall back to JS callerFilter checks because NativeFilteredListener attaches directly.
  attach?: (address: NativePointer, callbacks: InvocationListenerCallbacks) => InvocationListener;
};

// `self` and `_cmd` occupy the first two argument registers.
const IMPLICIT_ARG_COUNT = 2;

// Entry range of a swizzle NativeCallback used by the crash reporter to attribute faults after release.
const SWIZZLE_CALLBACK_ENTRY_BYTES = 16;

type InstalledObjcHook = FunctionHook<InvocationArguments, InvocationReturnValue, ObjcHookCall> &
  SwizzledObjcHook<ObjcHookCall> & {
    hook: ObjcHook;
    target: string;
    inArgDecoders: ParamDecoder<NativePointer>[];
    outArgDecoders: ParamDecoder<NativePointer>[];
    retTypeDecoder?: Decoder<NativePointer>;
    callerFilter?: NativeCallerFilter;
    swizzled: boolean;
    // Includes self, _cmd, and general-purpose register arguments.
    argCount: number;
    readsFpRegisters: boolean;
  };

const OBJC_NATIVE_FILTERING: NativeFiltering<InstalledObjcHook> = {
  jsListenerReason: (installedHook) => (installedHook.needsStackTrace ? "a hook records stack traces" : undefined),
  argCount: (installedHook) => installedHook.argCount,
  readsRegisters: (installedHook) => installedHook.readsFpRegisters,
  statsHook: (installedHook) => installedHook.hook,
  describe: (installedHook) => installedHook.target,
};

type ObjcHookCall = {
  logTarget: string;
  self: NativePointer;
  // Saved for `out` params because InvocationArguments is only valid during onEnter.
  args: NativePointer[];
  argsIn: DecodedValue[];
  outArgDecoders: ParamDecoder<NativePointer>[];
  // The address at which the caller wants a large struct.
  returnedStruct?: NativePointer;
  stackTrace: HookStackTrace;
  decodeMs: number;
  // Only of a hook that sets the return value: what the method returned, and what the caller gets instead.
  returnValue?: NativePointer;
  setReturnValue?: ObjcSetValue;
};

function inFloatRegister(type: string): boolean {
  return argSlotType(type) !== "void *";
}

// Each objc_copyClassNamesForImage call scans the entire Objective-C class table, so beyond two images a single
// cached objc_getClassList pass is faster.
const MAX_PER_IMAGE_CLASS_LOOKUPS = 2;

export function loadedClassesMatching(
  pattern: NamePattern,
  loadedClassNames?: readonly string[],
  addedModules?: readonly Module[],
): Map<string, ObjC.Object> {
  const classes = new Map<string, ObjC.Object>();
  const names = addedModules
    ? (objcClassNamesInModules(addedModules, MAX_PER_IMAGE_CLASS_LOOKUPS) ?? loadedObjcClassNames())
    : (loadedClassNames ?? loadedObjcClassNames());
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    if (!pattern.test(name)) continue;
    const objcClass = ObjC.classes[name];
    if (objcClass) classes.set(name, objcClass);
  }
  return classes;
}

function implementsOwnSelector(cls: NativePointer, sel: NativePointer): boolean {
  const api = ObjC.api;
  const method: NativePointer = api.class_getInstanceMethod(cls, sel);
  if (method.isNull()) return false;
  const superCls: NativePointer = api.class_getSuperclass(cls);
  if (superCls.isNull()) return true;
  return !method.equals(api.class_getInstanceMethod(superCls, sel));
}

function structDecoder(decodable: Decodable, layout: StructLayout | undefined): Decoder<NativePointer> | undefined {
  return layout && decodable.settings.decoder === undefined ? new ObjcStructDecoder(decodable, layout) : undefined;
}

const UNSWIZZLABLE =
  "takes or returns a union, bit field, vector or C++ class by value, or a small struct on the stack, which a swizzle can't pass on";

type ObjcSet = { paramIndex: number; place: NativeArgSlot; source: ObjcSetSource };
type ObjcChanges = { sets: ObjcSet[]; returnSet?: ObjcSetSource; changedParams: ReadonlySet<number> };

// Builds what a hook's `set` writes, once at install time. An encoding that can't take the value is reported here.
function planObjcChanges(hook: ObjcHook, argPlaces: readonly ArgPlace[]): ObjcChanges {
  const sets: ObjcSet[] = [];
  let returnSet: ObjcSetSource | undefined;
  const report = (what: string, e: unknown) => {
    const message = e instanceof SetNotSupported ? e.message : `failed to build the value: ${e}`;
    logger.warn(`${describeObjcHook(hook)}: ${what} ${message}. The hook records the call without changing the value.`);
  };

  hook.params.forEach((param, paramIndex) => {
    if (param.settings.set === undefined) return;
    if (param.direction === "out") {
      logger.warn(`${describeObjcHook(hook)}: 'set' on the parameter #${paramIndex} has no effect with 'direction: out'.`);
      return;
    }
    const place = argPlaces[paramIndex];
    const encoding = hook.encodedArgTypes[paramIndex];
    if (place === undefined || encoding === undefined || place.kind === "struct") {
      report(`'set' of the parameter #${paramIndex}`, new SetNotSupported("frooky doesn't know where this argument is passed"));
      return;
    }
    try {
      sets.push({ paramIndex, place, source: objcSetSource(encoding, param.type, param.settings.set) });
    } catch (e) {
      report(`'set' of the parameter #${paramIndex}`, e);
    }
  });

  const returnsSet = hook.returns?.settings.set;
  if (returnsSet !== undefined) {
    try {
      returnSet = objcSetSource(hook.encodedReturnType, hook.returns!.type, returnsSet);
    } catch (e) {
      report("'set' of the return value", e);
    }
  }
  return { sets, returnSet, changedParams: new Set(sets.map(({ paramIndex }) => paramIndex)) };
}

export class ObjcHookManager extends HookManager<ObjcHookDeclaration, ObjcHook, NativePointer> {
  private readonly installedHooks = new Map<ObjcHook, InstalledObjcHook>();
  private readonly failedHooks = new WeakSet<ObjcHook>();
  private readonly hookIndex = new HookedCodeIndex<ObjcHook>("objc");
  private readonly listeners: FunctionListeners<InvocationArguments, InvocationReturnValue, InstalledObjcHook>;
  private readonly swizzler = new ObjcSwizzler<ObjcHookCall>();
  private readonly mechanism: ObjcHookMechanism;
  private readonly codeSigningPolicy: CodeSigningPolicy;
  // Modules where Interceptor patching failed (e.g. dyld shared cache under Gadget); subsequent methods swizzle directly.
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

  async resolveHooks(
    declarations: ObjcHookDeclaration[],
    source?: string,
    laterHooks?: LaterHooks<ObjcHook[]>,
  ): Promise<Resolution<ObjcHook[] | null>[]> {
    logger.info(
      `Resolving ${plural(declarations.length, "Objective-C hook")} in ${plural(new Set(declarations.map((h) => h.objcClass)).size, "class", "classes")}${fromSource(source)}`,
    );

    const indicesByLookup = new Map<string, number[]>();
    declarations.forEach((declaration, i) => {
      const key = `${declaration.objcClass}${declaration.includeSubclasses ? " with subclasses" : ""}`;
      let list = indicesByLookup.get(key);
      if (!list) {
        list = [];
        indicesByLookup.set(key, list);
      }
      list.push(i);
    });

    const ownMethodsCache = new Map<string, Map<string, string[]>>();
    let loadedClassNames: readonly string[] | undefined;

    const results: Resolution<ObjcHook[] | null>[] = new Array(declarations.length);
    for (const indices of indicesByLookup.values()) {
      const { objcClass: className, includeSubclasses = false } = declarations[indices[0]];
      const pattern = className.includes("*") ? compileNamePattern(className) : undefined;
      const findClasses = (addedModules?: readonly Module[]): Map<string, ObjC.Object> => {
        if (pattern) {
          if (!addedModules) loadedClassNames ??= loadedObjcClassNames();
          return loadedClassesMatching(pattern, loadedClassNames, addedModules);
        }
        const objcClass = ObjC.classes[className];
        return objcClass ? new Map([[className, objcClass]]) : new Map();
      };
      const resolutions = lookUpTypes<ObjC.Object, ObjcHook>({
        indices,
        // Treat includeSubclasses as a pattern so subclasses loaded later are hooked too.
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
          const hooks = classes.flatMap((objcClass) => this.resolveMethods(objcClass, declarations[index]));
          if (hooks.length === 0) logger.warn(`No class matching '${className}' implements ${declarations[index].method}${fromSource(source)}`);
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

  private warnAboutOverridingSubclasses(classes: ObjC.Object[], hooks: ObjcHook[], source?: string): void {
    for (const objcClass of classes) {
      const className = objcClass.$className;
      const classHooks = hooks.filter((h) => h.objcClass === className);
      const overridingByHook = subclassesOverriding(
        objcClass,
        classHooks.map(({ methodType, selector, address }) => ({ kind: methodType === "class" ? "+" : "-", selector, implementation: address })),
      );
      for (const [i, hook] of classHooks.entries()) {
        const overriding = overridingByHook[i];
        if (overriding.length === 0) continue;
        const examples = overriding.slice(0, 3).join(", ") + (overriding.length > 3 ? ", ..." : "");
        logger.warn(
          `${plural(overriding.length, "loaded subclass", "loaded subclasses")} of ${hook.objcClass} ${overriding.length === 1 ? "implements" : "implement"} ${describeObjcHook(hook)} themselves (${examples}), so their calls aren't recorded: set 'includeSubclasses: true' on the collection to hook them too${fromSource(source)}`,
        );
      }
    }
  }

  private warnAboutSharedImplementations(
    classes: ObjC.Object[],
    hooks: ObjcHook[],
    ownMethodsCache: Map<string, Map<string, string[]>>,
    source?: string,
  ): void {
    for (const objcClass of classes) {
      const className = objcClass.$className;
      const classHooks = hooks.filter((h) => h.objcClass === className);
      if (classHooks.length === 0) continue;
      const hookedByImplementation = new Map<string, string[]>();
      for (const hook of classHooks) {
        const address = hook.address.strip().toString();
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

  private resolveMethods(objcClass: ObjC.Object, declaration: ObjcHookDeclaration): ObjcHook[] {
    const { kind, selector } = parseObjcMethodName(declaration.method);
    const pattern = selector.includes("*") ? compileNamePattern(selector) : undefined;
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
        hooks.push(this.resolveMethod(objcClass, methodName, declaration));
      } catch (e) {
        logger.warn(`Skipping hook for '${methodName}' of class '${objcClass.$className}': ${e instanceof Error ? e.message : e}`);
      }
    }
    return hooks;
  }

  private resolveMethod(objcClass: ObjC.Object, methodName: string, declaration: ObjcHookDeclaration): ObjcHook {
    const method: ObjC.ObjectMethod = objcClass[methodName];
    const signature = parseObjcMethodEncoding(method.types);
    const objcClassName = objcClass.$className;
    const { decoderSettings } = declaration;

    let params: Param[];
    if (declaration.params) {
      if (declaration.params.length !== signature.argTypes.length) {
        throw new Error(
          `${plural(declaration.params.length, "param")} declared, but the method takes ${signature.argTypes.length} (without self and _cmd)`,
        );
      }
      params = declaration.params.map((param) => ({ ...param, declaringClass: objcClassName }));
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
      address: method.implementation,
      methodHandle: method.handle,
      classHandle: methodName[0] === "+" ? ObjC.api.object_getClass(objcClass.handle) : objcClass.handle,
      params,
      encodedArgTypes: signature.argTypes,
      encodedReturnType: signature.returnType,
      structCallTypes: signature.structCallTypes,
      // The Interceptor path knows Apple's arm64 registers only.
      structLayouts: Process.arch === "arm64" ? signature.structLayouts : undefined,
      ...(signature.returnType !== "void" && {
        returns: { type: signature.returnType, declaringClass: objcClassName, settings: declaration.returns ?? decoderSettings },
      }),
      hookSettings: declaration.hookSettings,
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
      if (this.failedHooks.has(hook)) continue;
      const target = describeObjcHook(hook);
      try {
        this.install(hook, target);
      } catch (e) {
        this.failedHooks.add(hook);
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
      this.failedHooks.delete(hook);
      const installedHook = this.installedHooks.get(hook);
      if (!installedHook) continue;
      if (installedHook.swizzled && hook.methodHandle) {
        this.swizzler.remove(hook.methodHandle, installedHook);
      } else {
        this.listeners.remove(hook.address, installedHook);
      }
      installedHook.callerFilter?.dispose();
      this.installedHooks.delete(hook);
      this.hookIndex.delete(hook);
    }
  }

  crashHookLookup(): HookedCodeIndex<ObjcHook> {
    return this.hookIndex;
  }

  // Restores swizzled methods and waits for callbacks to drain before the agent unloads and frees them.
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
    const same = installedHook?.swizzled && hook.methodHandle ? this.swizzler.hooksAt(hook.methodHandle) : this.listeners.hooksAt(hook.address);
    return same.map((other) => other.hook).filter((other) => other !== hook);
  }

  private install(hook: ObjcHook, target: string): void {
    const argDecoders = this.resolveArgDecoders(hook.params, hook.returns);
    const { args: argLayouts, returns: returnLayout } = hook.structLayouts ?? { args: [] };
    const withStructs = (decoders: ParamDecoder<NativePointer>[]) =>
      decoders.map((argDecoder) => {
        const { argIndex, decoder } = argDecoder;
        return { ...argDecoder, decoder: structDecoder(hook.params[argIndex], argLayouts[argIndex]) ?? decoder };
      });
    const retTypeDecoder = hook.returns && (structDecoder(hook.returns, returnLayout) ?? this.resolveRetTypeDecoder(hook.returns));
    const { callerFilter } = hook.hookSettings;
    const installedHook = this.createCallbacks({
      hook,
      target,
      inArgDecoders: withStructs(argDecoders.in),
      outArgDecoders: withStructs(argDecoders.out),
      retTypeDecoder,
      callerFilter: callerFilter ? new NativeCallerFilter(callerFilter, target) : undefined,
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
      : { start: hook.address, size: INTERCEPTOR_PATCH_BYTES };
    this.hookIndex.add(hook, { description: target, address: hook.address, ranges: [range] });
    installedHook.callerFilter?.report();
  }

  private addHook(installedHook: InstalledObjcHook, target: string): boolean {
    const { hook } = installedHook;
    const { methodHandle, address } = hook;
    const callTypes = swizzleCallTypes(hook);
    if (methodHandle !== undefined && callTypes && this.swizzler.hooksAt(methodHandle).length > 0) {
      this.swizzler.add(methodHandle, address, callTypes, installedHook);
      return true;
    }
    const first = this.listeners.hooksAt(address).length === 0;
    const swizzle = (reason: string): true => {
      this.swizzler.add(methodHandle!, address, callTypes!, installedHook);
      logger.debug(`${target}: swizzled, as ${reason}`);
      return true;
    };
    const swizzlable = first && methodHandle !== undefined && callTypes !== undefined;
    if (swizzlable) {
      const reason = this.swizzleReason(address);
      if (reason !== undefined) return swizzle(reason);
    } else if (first && this.codeSigningPolicy === "required" && !isInApp(address)) {
      // Interceptor.attach() wouldn't throw, but never see a call.
      throw new Error(`without a jailbreak, frooky can't hook a method of iOS that ${UNSWIZZLABLE}`);
    }
    try {
      this.listeners.add(address, installedHook);
    } catch (e) {
      if (!swizzlable) throw e;
      const module = moduleRegistry.findByAddress(address.strip());
      if (module) this.unpatchableModules.add(module.path);
      return swizzle(`the Interceptor can't patch its implementation: ${e instanceof Error ? e.message : e}`);
    }
    if (first) {
      const why = methodHandle === undefined || swizzlable ? "" : `, as it ${UNSWIZZLABLE}`;
      logger.debug(`${target}: hooked with the Interceptor${why}`);
    }
    return false;
  }

  private swizzleReason(implementation: NativePointer): string | undefined {
    if (this.mechanism === "swizzle") return "swizzling is forced";
    if (this.codeSigningPolicy === "required") return "code signing is required, where the Interceptor is unavailable";
    const module = moduleRegistry.findByAddress(implementation.strip());
    if (module && this.unpatchableModules.has(module.path)) return `the Interceptor failed to patch an implementation in ${module.name}`;
    return undefined;
  }

  private createCallbacks(
    installedHook: Omit<InstalledObjcHook, "enter" | "leave" | "enterSwizzled" | "leaveSwizzled" | "argCount" | "readsFpRegisters">,
  ): InstalledObjcHook {
    const hookManager = this;
    const { hook, target } = installedHook;
    // Registers follow the type encoding. Those of the arguments after a value of unknown layout, e.g. a union, aren't known.
    const argPlaces = planArgPlaces(hook.encodedArgTypes, hook.structLayouts?.args);
    const decodedParamCount = argPlaces.length;
    // A struct's slot is only a placeholder: readStructArg() replaces its value.
    const argSlots = argPlaces.map((place): NativeArgSlot => (place.kind === "struct" ? { kind: "int", argIndex: 0 } : place));
    const structArgs = argPlaces.flatMap((place, index) => (place.kind === "struct" ? [{ place, index }] : []));
    const returnLayout = hook.structLayouts?.returns;
    const returnedInMemory = returnLayout !== undefined && returnsInMemory(returnLayout);
    // Only the Interceptor has to know the registers: a swizzle gets each argument from Frida.
    const readable = (argDecoder: ParamDecoder<NativePointer>) =>
      argDecoder.argIndex < decodedParamCount ? argDecoder : { ...argDecoder, decoder: new ObjcUnsupportedDecoder(hook.params[argDecoder.argIndex]) };
    const inArgDecoders = installedHook.inArgDecoders.map(readable);
    const outArgDecoders = installedHook.outArgDecoders.map(readable);
    const floatRetSlot = planFloatRetTypeSlot({ type: argSlotType(hook.encodedReturnType) });
    const recordsStackTrace = needsStackTrace(hook.hookSettings);
    const needsArgs = installedHook.inArgDecoders.length > 0 || installedHook.outArgDecoders.length > 0;
    const changes = planObjcChanges(hook, argPlaces);
    // With `set`, also a method without a return value: its arguments are changed after `enter`, and the event shows them.
    const recordsOnLeave = installedHook.retTypeDecoder !== undefined || installedHook.outArgDecoders.length > 0 || changes.sets.length > 0;
    // A swizzle passes each value on with the callback type of its slot, which is not always the register's width.
    const swizzleTypes = changes.sets.length > 0 || changes.returnSet ? swizzleCallTypes(hook) : undefined;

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
          methodArgs = collectArgs(args, context.context, argSlots);
          for (const { place, index } of structArgs) methodArgs[index] = readStructArg(place, args, context.context);
          // Pad undecoded arguments after a by-value struct so their decoders still receive a slot.
          for (let i = decodedParamCount; i < hook.params.length; i++) methodArgs.push(ptr(0));
        }

        const logTarget = hookManager.callLogTarget(target);
        const decodeStart = Date.now();
        const argsIn = inArgDecoders.length > 0 ? hookManager.decodeArgs(methodArgs, inArgDecoders, logTarget) : [];
        const decodeMs = Date.now() - decodeStart;
        const stackTrace = recordsStackTrace
          ? hookManager.stackTrace.build(hook.hookSettings, {
              ctx: context.context,
              unsafeContext: detectUnsafeContext(context.context),
              filterCallers: false,
            })
          : EMPTY_STACK_TRACE;
        const call: ObjcHookCall = {
          logTarget,
          self: args[0],
          args: methodArgs,
          argsIn,
          outArgDecoders,
          returnedStruct: returnedInMemory ? (context.context as Arm64CpuContext).x8 : undefined,
          stackTrace,
          decodeMs,
        };
        if (recordsOnLeave) return call;
        hookManager.leave(installedHook, call, NULL);
      } catch (e) {
        hookManager.reportHookError(hook, e, `Decoder error during 'onEnter' argument decoding of ${target}`);
      } finally {
        leaveHookCode(tid);
      }
      return undefined;
    };

    const changeArgs = (context: InvocationContext, args: InvocationArguments, call: ObjcHookCall): void => {
      const tid = enterHookCode();
      if (tid === undefined) return;
      try {
        for (const { paramIndex, place, source } of changes.sets) {
          const bits = objcSetBits(source(), place.kind === "float" ? place.byteLength : 8);
          writeArgSlot(args, context.context, place, bits);
          call.args[paramIndex] = bits;
        }
        call.argsIn = hookManager.withObjcChangedValues(call.argsIn, inArgDecoders, call.args, call.logTarget, changes.changedParams);
      } catch (e) {
        hookManager.reportHookError(hook, e, `Error during 'set' of the arguments of ${target}`);
      } finally {
        leaveHookCode(tid);
      }
    };

    const leave = (context: InvocationContext, returnValue: InvocationReturnValue, call: ObjcHookCall) => {
      const tid = enterHookCode();
      if (tid === undefined) return;
      try {
        // A copy, because returnValue.replace() in changeResult() changes what returnValue reads.
        let value: NativePointer = floatRetSlot ? (readFloatArgBits(context.context, floatRetSlot) ?? ptr(0)) : returnValue.add(0);
        if (returnLayout) value = call.returnedStruct ?? readReturnedStruct(returnLayout, context.context, returnValue);
        if (changes.returnSet) call.returnValue = value;
        else hookManager.leave(installedHook, call, value);
      } finally {
        leaveHookCode(tid);
      }
    };

    const changeResult = (context: InvocationContext, returnValue: InvocationReturnValue, call: ObjcHookCall): void => {
      if (call.returnValue === undefined) return;
      const tid = enterHookCode();
      if (tid === undefined) return;
      try {
        const bits = objcSetBits(changes.returnSet!(), floatRetSlot?.byteLength ?? 8);
        if (floatRetSlot) writeFloatRegister(context.context, 0, floatRetSlot.byteLength, bits);
        else returnValue.replace(bits);
        hookManager.leave(installedHook, call, call.returnValue, bits);
      } catch (e) {
        hookManager.reportHookError(hook, e, `Error during 'set' of the return value of ${target}`);
      } finally {
        leaveHookCode(tid);
      }
    };

    return {
      ...installedHook,
      argCount: needsArgs ? Math.max(IMPLICIT_ARG_COUNT, argCountOf(argPlaces)) : 1,
      readsFpRegisters: (needsArgs && readsRegisters(argPlaces)) || (recordsOnLeave && (floatRetSlot !== undefined || returnLayout !== undefined)),
      enter,
      ...(recordsOnLeave && { leave }),
      ...(changes.sets.length > 0 && { changeArgs }),
      ...(changes.returnSet && { changeResult }),
      changeSwizzledArgs(rawArgs, call) {
        if (changes.sets.length === 0) return;
        // The hooks of a call share the array.
        call.args = [...call.args];
        for (const { paramIndex, source } of changes.sets) {
          const slotType = swizzleTypes?.argTypes[paramIndex];
          if (paramIndex >= rawArgs.length || typeof slotType !== "string" || slotType === "...") continue;
          const value = source();
          rawArgs[paramIndex] = objcSwizzleValue(value, slotType);
          call.args[paramIndex] = objcSetBits(value, slotType === "float" ? 4 : 8);
        }
        call.argsIn = hookManager.withObjcChangedValues(call.argsIn, installedHook.inArgDecoders, call.args, call.logTarget, changes.changedParams);
      },
      changeSwizzledReturn(_returnValue, call) {
        const returnType = swizzleTypes?.returnType;
        if (!call.setReturnValue || typeof returnType !== "string" || returnType === "void") return undefined;
        return objcSwizzleValue(call.setReturnValue, returnType);
      },
      enterSwizzled(self, methodArgs, buildStackTrace) {
        try {
          const logTarget = hookManager.callLogTarget(target);
          const decodeStart = Date.now();
          const argsIn = installedHook.inArgDecoders.length > 0 ? hookManager.decodeArgs(methodArgs, installedHook.inArgDecoders, logTarget) : [];
          const decodeMs = Date.now() - decodeStart;
          const { outArgDecoders } = installedHook;
          const call: ObjcHookCall = { logTarget, self, args: methodArgs, argsIn, outArgDecoders, stackTrace: buildStackTrace(), decodeMs };
          if (recordsOnLeave) return call;
          hookManager.leave(installedHook, call, NULL);
        } catch (e) {
          hookManager.reportHookError(hook, e, `Decoder error during 'onEnter' argument decoding of ${target}`);
        }
        return undefined;
      },
      leaveSwizzled(returnValue, call) {
        call.setReturnValue = changes.returnSet?.();
        hookManager.leave(
          installedHook,
          call,
          returnValue,
          call.setReturnValue ? objcSetBits(call.setReturnValue, floatRetSlot?.byteLength ?? 8) : undefined,
        );
      },
    };
  }

  // Decodes the values that `set` changed again, so that the event shows both.
  private withObjcChangedValues(
    decoded: DecodedValue[],
    paramDecoders: readonly ParamDecoder<NativePointer>[],
    args: readonly NativePointer[],
    logTarget: string,
    changedParams: ReadonlySet<number>,
  ): DecodedValue[] {
    return decoded.map((value, index) => {
      const paramDecoder = paramDecoders[index];
      if (!paramDecoder || !changedParams.has(paramDecoder.argIndex)) return value;
      let setValue;
      try {
        setValue = this.decodeArg(args as NativePointer[], paramDecoder, logTarget).value;
      } catch (e) {
        logger.debug(`Failed to decode the changed value of parameter #${paramDecoder.argIndex}: ${e}`);
      }
      const { value: originalValue, ...rest } = value;
      return { ...rest, originalValue, value: setValue };
    });
  }

  private leave(
    installedHook: Omit<InstalledObjcHook, "enter" | "leave" | "enterSwizzled" | "leaveSwizzled" | "argCount" | "readsFpRegisters">,
    call: ObjcHookCall,
    returnValue: NativePointer,
    setReturnBits?: NativePointer,
  ): void {
    const { hook, target, retTypeDecoder } = installedHook;
    const { outArgDecoders } = call;
    const decodeStart = Date.now();
    // Decode return value first so `out` parameters with `length: $ret` can read it.
    let decodedRetValue: DecodedValue | undefined;
    if (retTypeDecoder) {
      try {
        decodedRetValue = this.decodeValue(retTypeDecoder, returnValue, this.returnValueTarget(call.logTarget));
        if (setReturnBits !== undefined) {
          const setDecoded = this.decodeValue(retTypeDecoder, setReturnBits, this.returnValueTarget(call.logTarget));
          const { value, ...rest } = decodedRetValue;
          decodedRetValue = { ...rest, originalValue: value, value: setDecoded.value };
        }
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
