// before any lazy import of frida-swift-bridge, whose lib/macho.js runs at import time
import "../swiftBridgeWorkarounds";
import ObjC from "frida-objc-bridge";
import type { Class, Enum, Struct } from "frida-swift-bridge/dist/lib/types.js";
import { FrookyAgent } from "../../../FrookyAgent";
import { findCachedModuleByAddress } from "../../../native/cachedModuleMap";
import { FunctionHook, FunctionListeners, NativeFiltering } from "../../../native/hook/functionListeners";
import { HookedCodeIndex } from "../../../native/hook/hookedCodeIndex";
import { INTERCEPTOR_PATCH_BYTES } from "../../../native/hook/nativeHook";
import { addressHashCode } from "../../../native/hook/nativeHookEvent";
import { NativeCallerFilter } from "../../../native/nativeCallerFilter";
import { detectUnsafeContext } from "../../../native/unsafeContext";
import { Decoder } from "../../../shared/decoders/baseDecoder";
import { Param } from "../../../shared/decoders/decodable";
import { DecodedValue } from "../../../shared/decoders/decodedValue";
import { countFilteredCall } from "../../../shared/hook/hook";
import { enterHookCode, leaveHookCode } from "../../../shared/hook/hookCodeGuard";
import { SwiftHookDeclaration, SwiftTypeKind } from "../../../shared/hook/hookDeclaration";
import { DecodedArgs, HookManager, LaterHooks, ParamDecoder, Resolution } from "../../../shared/hook/hookManager";
import { logger } from "../../../shared/logger";
import { EMPTY_STACK_TRACE, HookStackTrace, needsStackTrace, PlatformStackTrace } from "../../../shared/platformStackTrace";
import { fromSource, namePatternToRegExp, plural } from "../../../shared/utils";
import { SwiftDecoderResolver } from "../decoders/swiftDecoderResolver";
import { isInout, locateSwiftReturnValue, planSwiftArgs, readSwiftValue, SwiftValue, swiftValueBufferSize, withoutInout } from "../swiftArgLocator";
import {
  isMangledSwiftSymbol,
  matchesSwiftMethodDeclaration,
  matchesSwiftMethodName,
  parseSwiftMethodSignature,
  returnsVoid,
  withoutStatic,
} from "../swiftMethodDeclaration";
import {
  clearSymbolCaches,
  findMethodBySymbol,
  findValueTypeMethods,
  hasSwiftSymbols,
  mangledNameAt,
  SwiftMethodDetails,
} from "../swiftMethodSymbols";
import { lookUpTypes } from "../../typeLookup";
import {
  ensureSwiftBridgeTypes,
  qualifiedName,
  refreshTypeIndex,
  swiftLayoutOf,
  SwiftType,
  typeEntriesMatchingName,
  typeEntriesOf,
} from "../swiftRuntimeTypes";
import { describeSwiftHook, SwiftHook } from "./swiftHook";

export { typeNameSuffixes } from "../swiftRuntimeTypes";
import { SwiftHookEvent } from "./swiftHookEvent";

// the Swift calling convention passes `self` in this register on arm64, and the address for a value returned by address
// in x8; a method that throws has the error it threw in x21 on leave, else 0
const SWIFT_SELF_REGISTER = "x20";
const RETURN_BUFFER_REGISTER = "x8";
const ERROR_REGISTER = "x21";

// A Swift Error in x21 bridges to NSError on Apple platforms; fall back to its address if ObjC isn't available
function describeSwiftError(errorPtr: NativePointer): string {
  try {
    return ObjC.available ? String(new ObjC.Object(errorPtr)) : errorPtr.toString();
  } catch {
    return errorPtr.toString();
  }
}

// The loaded types a declared name matches, or only those of `addedModules`: their qualified name or its end, so
// `CryptoKit.Insecure.MD5`, `Insecure.MD5` and `MD5` all match that type, and `MD5` the types of that name in every
// module. A `*` pattern matches any of these names. Only the matching types are built.
function findTypes(kind: SwiftTypeKind, declaredName: string, addedModules?: readonly Module[]): Map<string, SwiftType> {
  const found = new Map<string, SwiftType>();
  if (!declaredName.includes("*")) {
    const entries = addedModules
      ? typeEntriesOf(kind, addedModules).filter((entry) => entry.names.includes(declaredName))
      : typeEntriesMatchingName(kind, declaredName);
    for (const entry of entries) found.set(entry.qualifiedName, entry.build());
    return found;
  }
  const pattern = namePatternToRegExp(declaredName);
  for (const entry of typeEntriesOf(kind, addedModules)) {
    if (entry.names.some((name) => pattern.test(name))) {
      found.set(entry.qualifiedName, entry.build());
    }
  }
  return found;
}

// Why no method of these types was found, if their module has no Swift symbols: a build for release strips them
function strippedReason(types: SwiftType[]): string {
  const stripped = new Set<string>();
  for (const type of types) {
    const module = findCachedModuleByAddress(type.descriptor.handle);
    if (module && !hasSwiftSymbols(module)) stripped.add(module.name);
  }
  if (stripped.size === 0) return "";
  return `: ${[...stripped].join(", ")} has no Swift symbols, as a build for release strips them, so frooky finds no methods of its structs and enums and no names of its classes' methods`;
}

let swiftAvailable: boolean | undefined;

async function ensureSwiftAvailable(): Promise<boolean> {
  if (swiftAvailable === undefined) {
    const { default: Swift } = await import("frida-swift-bridge");
    swiftAvailable = Swift.available;
    if (swiftAvailable) await ensureSwiftBridgeTypes();
  }
  return swiftAvailable;
}

// A registered hook with what it uses on every call, resolved once
type InstalledSwiftHook = FunctionHook<InvocationArguments, InvocationReturnValue, SwiftHookCall> & {
  hook: SwiftHook;
  target: string;
  inArgDecoders: ParamDecoder<SwiftValue>[];
  outArgDecoders: ParamDecoder<SwiftValue>[];
  retTypeDecoder?: Decoder<SwiftValue>;
  callerFilter?: NativeCallerFilter;
};

// The hooks whose callerFilters can be checked in native code, see FunctionListeners: a Swift hook reads its values from
// the registers, also `self` (x20), the return buffer (x8) and the error (x21), never from `args`
const SWIFT_NATIVE_FILTERING: NativeFiltering<InstalledSwiftHook> = {
  jsListenerReason: (installedHook) => (needsStackTrace(installedHook.hook.hookSettings) ? "a hook records stack traces" : undefined),
  argCount: () => 0,
  readsRegisters: () => true,
  statsHook: (installedHook) => installedHook.hook,
  describe: (installedHook) => installedHook.target,
};

// What a hook captured in onEnter, kept on Frida's per-call InvocationContext
type SwiftHookCall = {
  logTarget: string;
  hashCode?: string;
  args: SwiftValue[];
  argsIn: DecodedValue[];
  // the address x8 held on entry, for a value returned by address
  returnBuffer?: NativePointer;
  stackTrace: HookStackTrace;
  decodeMs: number;
};

// Hooks Swift methods with Frida's Interceptor and reads their arguments and return values where the Swift calling
// convention puts them, by the layouts of the types in the method's demangled symbol (swiftArgLocator.ts). Methods with
// an argument of a type whose layout frooky doesn't know are skipped; such a return value isn't recorded.
export class SwiftHookManager extends HookManager<SwiftHookDeclaration, SwiftHook, SwiftValue> {
  private readonly installedHooks = new Map<SwiftHook, InstalledSwiftHook>();
  private readonly hookIndex = new HookedCodeIndex<SwiftHook>();
  // several declarations can hook the same method
  private readonly listeners = new FunctionListeners<InvocationArguments, InvocationReturnValue, InstalledSwiftHook>(
    (address, callbacks) => Interceptor.attach(address, callbacks),
    SWIFT_NATIVE_FILTERING,
  );

  constructor(platformStackTrace: PlatformStackTrace, frookyAgent: FrookyAgent) {
    super(SwiftDecoderResolver, platformStackTrace, frookyAgent);
  }

  // A type that isn't loaded is Waiting until a module that has it loads. A `*` pattern keeps matching the types of
  // modules that load later: their hooks go to `laterHooks`. See lookUpTypes().
  async resolveHooks(
    inputHooks: SwiftHookDeclaration[],
    source?: string,
    laterHooks?: LaterHooks<SwiftHook[]>,
  ): Promise<Resolution<SwiftHook[] | null>[]> {
    logger.info(
      `Resolving ${plural(inputHooks.length, "Swift hook")} in ${plural(new Set(inputHooks.map((h) => `${h.swiftKind} ${h.swiftType}`)).size, "type")}${fromSource(source)}`,
    );

    if (!(await ensureSwiftAvailable())) {
      logger.warn(
        `The Swift runtime isn't available (the Swift bridge supports arm64 only): ${plural(inputHooks.length, "Swift hook")} not installed`,
      );
      return inputHooks.map(() => null);
    }

    // each type is looked up once, no matter how many hooks target it
    const indicesByType = new Map<string, number[]>();
    inputHooks.forEach((inputHook, i) => {
      const key = `${inputHook.swiftKind} ${inputHook.swiftType}`;
      let list = indicesByType.get(key);
      if (!list) {
        list = [];
        indicesByType.set(key, list);
      }
      list.push(i);
    });

    const results: Resolution<SwiftHook[] | null>[] = new Array(inputHooks.length);
    try {
      // the types of the modules loaded since the last resolution, also those no waiting lookup has seen
      refreshTypeIndex();
      for (const indices of indicesByType.values()) {
        const { swiftKind, swiftType } = inputHooks[indices[0]];
        const resolutions = lookUpTypes<SwiftType, SwiftHook>({
          indices,
          isPattern: swiftType.includes("*"),
          find: (addedModules) => {
            const found = findTypes(swiftKind, swiftType, addedModules);
            if (!addedModules && found.size === 0) {
              logger.warn(
                `No loaded Swift ${swiftKind} matches '${swiftType}'${fromSource(source)}: its hooks wait until a module that has it loads. Check its name if the app has loaded it already.`,
              );
            }
            return found;
          },
          hooksFor: (index, types) => {
            const hooks = types.flatMap((type) => this.resolveMethods(type, inputHooks[index]));
            if (hooks.length === 0) {
              const { method } = inputHooks[index];
              const reason = isMangledSwiftSymbol(method) ? ": the symbol isn't loaded or is no method of it" : strippedReason(types);
              logger.warn(`No hookable method of Swift ${swiftKind} '${swiftType}' matches ${method}${reason}${fromSource(source)}`);
            }
            return hooks.length > 0 ? hooks : null;
          },
          install: (hooks) => this.registerHooks(hooks, source),
          laterHooks,
          // the symbol tables of large frameworks aren't kept between lookups
          afterModuleLoad: clearSymbolCaches,
        });
        indices.forEach((index, i) => (results[index] = resolutions[i]));
      }
    } finally {
      clearSymbolCaches();
    }
    return results;
  }

  // The methods a declaration can match: the one of a mangled symbol, else the methods the bridge lists for a class
  // (its vtable), or those of a struct or enum found by their symbols
  private candidateMethods(swiftType: SwiftType, inputHook: SwiftHookDeclaration): SwiftMethodDetails[] {
    if (isMangledSwiftSymbol(inputHook.method)) {
      const method = findMethodBySymbol(swiftType, qualifiedName(swiftType), inputHook.method);
      return method ? [method] : [];
    }
    if (inputHook.swiftKind !== "class") return findValueTypeMethods(swiftType as Struct | Enum, qualifiedName(swiftType));
    // a method without a symbol has no name
    return (swiftType as Class).$methods
      .filter((method) => (method.type === "Method" || method.type === "Init") && method.name !== undefined)
      .map((method) => ({ name: withoutStatic(method.name), address: method.address, isStatic: method.name.startsWith("static ") }));
  }

  // Every overload of `swiftType` that matches the declaration
  private resolveMethods(swiftType: SwiftType, inputHook: SwiftHookDeclaration): SwiftHook[] {
    const typeName = qualifiedName(swiftType);
    const { decoderSettings } = inputHook;
    const hooks: SwiftHook[] = [];
    const bySymbol = isMangledSwiftSymbol(inputHook.method);
    for (const method of this.candidateMethods(swiftType, inputHook)) {
      const signature = parseSwiftMethodSignature(method.name);
      if (!signature) {
        if (bySymbol || matchesSwiftMethodName(method.name, inputHook.method)) {
          logger.warn(`Skipping '${method.name}': frooky can't parse its demangled symbol`);
        }
        continue;
      }
      if (!bySymbol && !matchesSwiftMethodDeclaration(signature, inputHook.method)) continue;
      const argsPlan = planSwiftArgs(signature, swiftLayoutOf);
      if ("skipReason" in argsPlan) {
        logger.warn(`Skipping '${method.name}': ${argsPlan.skipReason}`);
        continue;
      }
      const returnLocation = returnsVoid(signature) ? undefined : locateSwiftReturnValue(signature.retTypeName, swiftLayoutOf);
      if (!returnsVoid(signature) && !returnLocation) {
        logger.warn(`Hooking '${method.name}' without its return value: frooky doesn't know where a '${signature.retTypeName}' is returned yet`);
      }

      let params: Param[];
      if (inputHook.params) {
        if (inputHook.params.length !== signature.argTypeNames.length) {
          logger.warn(
            `Skipping '${method.name}': ${plural(inputHook.params.length, "param")} declared, but the method takes ${signature.argTypeNames.length} (without self)`,
          );
          continue;
        }
        params = inputHook.params.map((param) => ({ ...param, declaringClass: typeName }));
      } else {
        // an `inout` argument is decoded on entry and on leave, as its value can change
        params = signature.argTypeNames.map((type, i) => ({
          type: withoutInout(type),
          ...(signature.argLabels[i] && { name: signature.argLabels[i] }),
          direction: isInout(type) ? "inout" : "in",
          declaringClass: typeName,
          settings: decoderSettings,
        }));
      }

      hooks.push({
        swiftType: typeName,
        swiftKind: inputHook.swiftKind,
        methodName: signature.methodName,
        methodSymbol: method.name,
        mangledSymbol: method.mangledName ?? mangledNameAt(method.address),
        isStatic: method.isStatic ?? false,
        address: method.address,
        argLabels: signature.argLabels,
        params,
        argLocations: argsPlan.args,
        ...(returnLocation && {
          returns: { type: signature.retTypeName, declaringClass: typeName, settings: inputHook.returns ?? decoderSettings },
          returnLocation,
        }),
        ...(signature.throws && { throws: true }),
        hookSettings: inputHook.hookSettings,
        decoderSettings,
      });
    }
    return hooks;
  }

  registerHooks(hooks: SwiftHook[], source?: string): number {
    let countSuccessfulHooks = 0;
    for (const hook of hooks) {
      if (this.installedHooks.has(hook)) {
        countSuccessfulHooks++;
        continue;
      }
      const target = describeSwiftHook(hook);
      try {
        this.install(hook, target);
      } catch (e) {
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
      const installedHook = this.installedHooks.get(hook);
      if (!installedHook) continue;
      this.listeners.remove(hook.address, installedHook);
      installedHook.callerFilter?.dispose();
      this.installedHooks.delete(hook);
      this.hookIndex.delete(hook);
    }
  }

  crashHookLookup(): HookedCodeIndex<SwiftHook> {
    return this.hookIndex;
  }

  describeInstalledHook(hook: SwiftHook): string | undefined {
    return this.installedHooks.get(hook)?.target;
  }

  otherHooksOnSameFunction(hook: SwiftHook): SwiftHook[] {
    return this.listeners
      .hooksAt(hook.address)
      .map((installedHook) => installedHook.hook)
      .filter((other) => other !== hook);
  }

  private install(hook: SwiftHook, target: string): void {
    const argDecoders = this.resolveArgDecoders(hook.params);
    const { callerFilter } = hook.hookSettings;
    const installedHook = this.createCallbacks({
      hook,
      target,
      inArgDecoders: argDecoders.in,
      outArgDecoders: argDecoders.out,
      retTypeDecoder: hook.returns ? this.resolveRetTypeDecoder(hook.returns) : undefined,
      callerFilter: callerFilter.length > 0 ? new NativeCallerFilter(callerFilter, target) : undefined,
    });
    try {
      this.listeners.add(hook.address, installedHook);
    } catch (e) {
      installedHook.callerFilter?.dispose();
      throw e;
    }
    this.installedHooks.set(hook, installedHook);
    this.hookIndex.add(hook, { description: target, address: hook.address, ranges: [{ start: hook.address, size: INTERCEPTOR_PATCH_BYTES }] });
    if (installedHook.callerFilter) logger.debug(installedHook.callerFilter.describe());
  }

  // The hook's part of its method's listener. The event of a method with neither a recorded return value nor an
  // `out` or `inout` argument is recorded on enter.
  private createCallbacks(installedHook: Omit<InstalledSwiftHook, "enter" | "leave">): InstalledSwiftHook {
    const hookManager = this;
    const { hook, target } = installedHook;
    const recordsStackTrace = needsStackTrace(hook.hookSettings);
    const recordsOnLeave = hook.returnLocation !== undefined || hook.throws === true || installedHook.outArgDecoders.length > 0;
    const hasOutDecoder = new Set<number>();
    const hasAnyDecoder = new Set<number>();
    const collectParamIndices = (decoders: ParamDecoder<SwiftValue>[], targetSet: Set<number>) => {
      for (const d of decoders) {
        targetSet.add(d.argIndex);
        if (!d.decoderArgs) continue;
        for (const source of Object.values(d.decoderArgs)) {
          if (source?.kind === "param") targetSet.add(source.index);
        }
      }
    };
    collectParamIndices(installedHook.outArgDecoders, hasOutDecoder);
    collectParamIndices(installedHook.inArgDecoders, hasAnyDecoder);
    for (const index of hasOutDecoder) hasAnyDecoder.add(index);
    // reusable scratch buffers for register-passed `in`-only args and return values, decoded synchronously under the JS lock
    const argScratch: (NativePointer | undefined)[] = hook.argLocations.map((location, i) =>
      location.kind === "registers" && hasAnyDecoder.has(i) && !hasOutDecoder.has(i) ? Memory.alloc(swiftValueBufferSize(location.size)) : undefined,
    );
    const retScratch = hook.returnLocation?.kind === "registers" ? Memory.alloc(swiftValueBufferSize(hook.returnLocation.size)) : undefined;
    const nullValue: SwiftValue = { handle: NULL };

    const enter = (context: InvocationContext): SwiftHookCall | undefined => {
      if (installedHook.callerFilter && !installedHook.callerFilter.matches(context.returnAddress)) {
        countFilteredCall(hook);
        return undefined;
      }
      const tid = enterHookCode();
      if (tid === undefined) return undefined;
      try {
        // only the methods of classes get `self` in that register; for structs and enums it holds no instance
        const registers = context.context as unknown as Record<string, NativePointer>;
        const self = hook.swiftKind === "class" && !hook.isStatic ? registers[SWIFT_SELF_REGISTER] : undefined;
        const stackTrace = recordsStackTrace
          ? hookManager.stackTrace.build(hook.hookSettings, {
              ctx: context.context,
              unsafeContext: detectUnsafeContext(context.context),
              filterCallers: false,
            })
          : EMPTY_STACK_TRACE;
        const logTarget = hookManager.callLogTarget(target);
        const decodeStart = Date.now();
        const argLocations = hook.argLocations;
        const args: SwiftValue[] = new Array(argLocations.length);
        for (let i = 0; i < argLocations.length; i++) {
          args[i] = hasAnyDecoder.has(i) ? readSwiftValue(context.context, argLocations[i], undefined, argScratch[i]) : nullValue;
        }
        const argsIn = installedHook.inArgDecoders.length > 0 ? hookManager.decodeArgs(args, installedHook.inArgDecoders, logTarget) : [];
        const call: SwiftHookCall = {
          logTarget,
          ...(hook.returnLocation?.kind === "returnBuffer" && { returnBuffer: registers[RETURN_BUFFER_REGISTER] }),
          hashCode: self && !self.isNull() ? addressHashCode(self) : undefined,
          args,
          argsIn,
          stackTrace,
          decodeMs: Date.now() - decodeStart,
        };
        if (recordsOnLeave) return call;
        hookManager.leave(installedHook, call, undefined);
      } catch (e) {
        hookManager.reportHookError(hook, e, `Decoder error during 'onEnter' argument decoding of ${target}`);
      } finally {
        leaveHookCode(tid);
      }
      return undefined;
    };

    const leave = (context: InvocationContext, _returnValue: InvocationReturnValue, call: SwiftHookCall) => {
      const tid = enterHookCode();
      if (tid === undefined) return;
      try {
        const registers = context.context as unknown as Record<string, NativePointer>;
        // a method that throws has the error it threw in x21 on leave, else 0
        const errorPtr = hook.throws ? registers[ERROR_REGISTER] : NULL;
        const threw = !errorPtr.isNull();
        const returnValue =
          hook.returnLocation && !threw ? readSwiftValue(context.context, hook.returnLocation, call.returnBuffer, retScratch) : undefined;
        const exception = threw ? describeSwiftError(errorPtr) : undefined;
        hookManager.leave(installedHook, call, returnValue, exception);
      } finally {
        leaveHookCode(tid);
      }
    };

    return { ...installedHook, enter, ...(recordsOnLeave && { leave }) };
  }

  private leave(
    installedHook: Omit<InstalledSwiftHook, "enter" | "leave">,
    call: SwiftHookCall,
    returnValue: SwiftValue | undefined,
    exception?: string,
  ): void {
    const { hook, target, outArgDecoders, retTypeDecoder } = installedHook;
    const decodeStart = Date.now();
    let decodedRetValue: DecodedValue | undefined;
    if (retTypeDecoder && returnValue) {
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
    const event = new SwiftHookEvent(hook, call.hashCode, decodedArgs, decodedRetValue, call.stackTrace, exception);
    this.frookyAgent.addEventToLog(event, hook, call.decodeMs + Date.now() - decodeStart);
  }
}
