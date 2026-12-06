import Swift from "frida-swift-bridge";
import { tryParseSwiftMethodSignature } from "frida-swift-bridge/dist/lib/symbols.js";
import { ContextDescriptorKind } from "frida-swift-bridge/dist/abi/metadatavalues.js";
import type { TargetClassDescriptor, TargetEnumDescriptor, TargetStructDescriptor } from "frida-swift-bridge/dist/abi/metadata.js";
import { findProtocolDescriptor, getAllFullTypeData } from "frida-swift-bridge/dist/lib/macho.js";
import type { RuntimeInstance } from "frida-swift-bridge/dist/lib/types.js";
import { Class, Enum, Struct } from "frida-swift-bridge/dist/lib/types.js";
import { FrookyAgent } from "../../../FrookyAgent";
import { FunctionHook, FunctionListeners } from "../../../native/hook/functionListeners";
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
import { lookUpTypes } from "../../typeLookup";
import { SwiftDecoderResolver } from "../decoders/swiftDecoderResolver";
import {
  countSwiftArguments,
  isMangledSwiftSymbol,
  matchesSwiftMethodDeclaration,
  matchesSwiftMethodName,
  returnsVoid,
  SwiftMethodSignature,
  withoutStatic,
} from "../swiftMethodDeclaration";
import { findMethodBySymbol, findValueTypeMethods, mangledNameAt, SwiftMethodDetails } from "../swiftMethodSymbols";
import { attachSwiftHook, loadedTypeDescriptors, qualifiedTypeName, SwiftTypeDescriptor } from "../swiftBridgeWorkarounds";
import { describeSwiftHook, SwiftHook } from "./swiftHook";
import { SwiftHookEvent } from "./swiftHookEvent";

type SwiftType = Class | Struct | Enum;

// the Swift calling convention passes `self` in this register on arm64
const SWIFT_SELF_REGISTER = "x20";

// the qualified names of the types findTypes() built, by type
const qualifiedNames = new Map<SwiftType, string>();

// e.g. `MyApp.LoginViewModel`, or `CryptoKit.Insecure.MD5` for a nested type
function qualifiedName(swiftType: SwiftType): string {
  return qualifiedNames.get(swiftType) ?? `${swiftType.$moduleName}.${swiftType.$name}`;
}

// The names a hook file can give a type: its qualified name and each shorter one down to its own name, e.g.
// `CryptoKit.Insecure.MD5`, `Insecure.MD5` and `MD5`
export function typeNameSuffixes(qualifiedName: string): string[] {
  const parts = qualifiedName.split(".");
  return parts.map((_, i) => parts.slice(i).join("."));
}

const KINDS_BY_DESCRIPTOR_KIND = new Map<ContextDescriptorKind, SwiftTypeKind>([
  [ContextDescriptorKind.Class, "class"],
  [ContextDescriptorKind.Struct, "struct"],
  [ContextDescriptorKind.Enum, "enum"],
]);

// A type of a loaded module, by its descriptor: building its Class, Struct or Enum parses its vtable and fields, which
// for every type of every module, as `Swift.modules` does, blocks the agent for many seconds. `names` are the names it
// can be declared by, see typeNameSuffixes().
type TypeEntry = { qualifiedName: string; names: string[]; descriptor: SwiftTypeDescriptor; build: () => SwiftType };

let typeEntries: Map<SwiftTypeKind, TypeEntry[]> | undefined;
// the entries of every kind by qualified name
const typeEntriesByName = new Map<string, TypeEntry>();

// The types of the modules loaded at the first lookup, read once
function typeEntriesOf(kind: SwiftTypeKind): TypeEntry[] {
  if (!typeEntries) {
    typeEntries = new Map([...KINDS_BY_DESCRIPTOR_KIND.values()].map((k) => [k, []]));
    // the protocol conformances the bridge bound to the types it keeps, by descriptor
    const conformancesByDescriptor = new Map(
      getAllFullTypeData().map(({ descriptor, conformances }) => [descriptor.handle.toString(), conformances]),
    );
    for (const descriptor of loadedTypeDescriptors()) {
      const entryKind = KINDS_BY_DESCRIPTOR_KIND.get(descriptor.getKind());
      if (!entryKind) continue;
      const conformances = conformancesByDescriptor.get(descriptor.handle.toString()) ?? {};
      const fullName = qualifiedTypeName(descriptor) ?? descriptor.getFullTypeName();
      let built: SwiftType | undefined;
      const build = (): SwiftType => {
        if (!built) {
          built =
            entryKind === "class"
              ? new Class(descriptor as TargetClassDescriptor, conformances)
              : entryKind === "struct"
                ? new Struct(descriptor as TargetStructDescriptor, conformances)
                : new Enum(descriptor as TargetEnumDescriptor, conformances);
          qualifiedNames.set(built, fullName);
        }
        return built;
      };
      const entry = { qualifiedName: fullName, names: typeNameSuffixes(fullName), descriptor, build };
      typeEntries.get(entryKind)!.push(entry);
      typeEntriesByName.set(fullName, entry);
    }
  }
  return typeEntries.get(kind)!;
}

// The loaded types a declared name matches: their qualified name or its end, so `CryptoKit.Insecure.MD5`,
// `Insecure.MD5` and `MD5` all match that type, and `MD5` the types of that name in every module. A `*` pattern matches
// any of these names. Only the matching types are built.
function findTypes(kind: SwiftTypeKind, declaredName: string): Map<string, SwiftType> {
  const pattern = declaredName.includes("*") ? namePatternToRegExp(declaredName) : undefined;
  const found = new Map<string, SwiftType>();
  for (const entry of typeEntriesOf(kind)) {
    if (pattern ? entry.names.some((name) => pattern.test(name)) : entry.names.includes(declaredName)) {
      found.set(entry.qualifiedName, entry.build());
    }
  }
  return found;
}

let knownTypeNames: Set<string> | undefined;

// The bridge's Interceptor reads every argument and return value from the integer registers (x0, x1, ...), but arm64
// passes these in the floating-point ones (d0, d1, ...), so it would decode another value
const FLOATING_POINT_TYPES = new Set(["Swift.Float", "Swift.Double", "Swift.Float16", "Swift.Float80", "CoreGraphics.CGFloat"]);

// The first floating-point type of the arguments, or of the return value if `withReturn`
function floatingPointType(signature: SwiftMethodSignature, withReturn: boolean): string | undefined {
  const types = withReturn ? [...signature.argTypeNames, signature.retTypeName] : signature.argTypeNames;
  return types.find((type) => FLOATING_POINT_TYPES.has(type));
}

// The first type of the arguments, or of the return value if `withReturn`, that the bridge's Interceptor can't map: it
// maps protocols and the Swift types of the modules it read, by a name without the enclosing types, so not a nested type
// (`MyApp.MastgTest.Direction`), nor an Objective-C class imported into Swift (`__C.NSDecimalNumber`), whose calls would
// each throw
function unmappableType(signature: SwiftMethodSignature, withReturn: boolean): string | undefined {
  knownTypeNames ??= new Set(getAllFullTypeData().map(({ descriptor }) => descriptor.getFullTypeName()));
  const types = withReturn ? [...signature.argTypeNames, signature.retTypeName] : signature.argTypeNames;
  return types.find((type) => !knownTypeNames!.has(type) && !type.includes("&") && !findProtocolDescriptor(type));
}

// the standard library, whose common value types (Int, String, Bool, Array, Optional, ...) are `@frozen`
const STANDARD_LIBRARY = "libswiftCore.dylib";

// whether a module is in the app's bundle, e.g. its main binary, `<App>.debug.dylib` or one of its frameworks
function isAppModule(module: Module): boolean {
  const mainPath = Process.mainModule.path;
  return module.path.startsWith(mainPath.slice(0, mainPath.lastIndexOf("/") + 1));
}

// The first struct or enum of the arguments, or of the return value if `withReturn`, that a library outside the app
// defines, e.g. `CryptoKit.SymmetricKeySize`. Apple's frameworks are built for library evolution: they pass such a
// value by address unless its type is `@frozen`, which its metadata doesn't tell, and the bridge's Interceptor would
// decode the address as the value. The app's own types and the standard library's are passed directly.
function libraryValueType(signature: SwiftMethodSignature, withReturn: boolean): string | undefined {
  const types = withReturn ? [...signature.argTypeNames, signature.retTypeName] : signature.argTypeNames;
  return types.find((type) => {
    const entry = typeEntriesByName.get(type);
    if (!entry || entry.descriptor.getKind() === ContextDescriptorKind.Class) return false;
    const module = Process.findModuleByAddress(entry.descriptor.handle);
    return module !== null && module.name !== STANDARD_LIBRARY && !isAppModule(module);
  });
}

// The signature the bridge's Interceptor maps the arguments by, or undefined for a symbol it can't parse
function parseSignature(demangledSymbol: string | undefined): SwiftMethodSignature | undefined {
  const parsed = demangledSymbol ? tryParseSwiftMethodSignature(demangledSymbol) : undefined;
  if (!parsed) return undefined;
  // the demangler writes an unlabeled argument as `_: Type` when another one has a label, e.g. `greet(_: Swift.String, times: Swift.Int)`
  const argLabels = parsed.argNames.map((label) => (label === "_" ? "" : label));
  return { methodName: parsed.methodName, argLabels, argTypeNames: parsed.argTypeNames, retTypeName: parsed.retTypeName };
}

// A registered hook with what it uses on every call, resolved once
type InstalledSwiftHook = FunctionHook<RuntimeInstance[], RuntimeInstance, SwiftHookCall> & {
  hook: SwiftHook;
  target: string;
  inArgDecoders: ParamDecoder<RuntimeInstance>[];
  outArgDecoders: ParamDecoder<RuntimeInstance>[];
  retTypeDecoder?: Decoder<RuntimeInstance>;
  callerFilter?: NativeCallerFilter;
};

// What a hook captured in onEnter, kept on Frida's per-call InvocationContext
type SwiftHookCall = {
  logTarget: string;
  hashCode?: string;
  args: RuntimeInstance[];
  argsIn: DecodedValue[];
  stackTrace: HookStackTrace;
  decodeMs: number;
};

// Hooks Swift methods with frooky's copy of the Swift bridge's Interceptor (attachSwiftHook()), which turns the raw
// arguments into Swift values by the types in the method's demangled symbol. Methods whose symbol the bridge can't
// parse, or whose values it would read from the wrong place, are skipped.
export class SwiftHookManager extends HookManager<SwiftHookDeclaration, SwiftHook, RuntimeInstance> {
  private readonly installedHooks = new Map<SwiftHook, InstalledSwiftHook>();
  // several declarations can hook the same method
  private readonly listeners = new FunctionListeners<RuntimeInstance[], RuntimeInstance, InstalledSwiftHook>((address, callbacks, installedHook) =>
    attachSwiftHook(address, installedHook.hook.methodSymbol, callbacks),
  );

  constructor(platformStackTrace: PlatformStackTrace, frookyAgent: FrookyAgent) {
    super(SwiftDecoderResolver, platformStackTrace, frookyAgent);
  }

  // A type that isn't found is looked up again whenever a module loads. A `*` pattern keeps matching types found
  // later: their hooks go to `laterHooks`.
  async resolveHooks(
    inputHooks: SwiftHookDeclaration[],
    source?: string,
    laterHooks?: LaterHooks<SwiftHook[]>,
  ): Promise<Resolution<SwiftHook[] | null>[]> {
    logger.info(
      `Resolving ${plural(inputHooks.length, "Swift hook")} in ${plural(new Set(inputHooks.map((h) => `${h.swiftKind} ${h.swiftType}`)).size, "type")}${fromSource(source)}`,
    );

    if (!Swift.available) {
      logger.warn(
        `The Swift runtime isn't available (the Swift bridge supports arm64 only): ${plural(inputHooks.length, "Swift hook")} not installed`,
      );
      return inputHooks.map(() => null);
    }

    // each type is looked up once, no matter how many hooks target it
    const indicesByType = new Map<string, number[]>();
    inputHooks.forEach((inputHook, i) => {
      const key = `${inputHook.swiftKind} ${inputHook.swiftType}`;
      indicesByType.set(key, [...(indicesByType.get(key) ?? []), i]);
    });

    const results: Resolution<SwiftHook[] | null>[] = new Array(inputHooks.length);
    for (const indices of indicesByType.values()) {
      const { swiftKind, swiftType } = inputHooks[indices[0]];
      // the bridge reads the types of the modules loaded when it starts, once, so a later lookup finds no new ones
      if (findTypes(swiftKind, swiftType).size === 0) {
        logger.warn(
          `No loaded Swift ${swiftKind} matches '${swiftType}'${fromSource(source)}: check its name. frooky finds the Swift types of the modules loaded when it starts, not yet those of modules the app loads later, so its hooks stay waiting.`,
        );
      }
      const resolutions = lookUpTypes<SwiftType, SwiftHook>({
        indices,
        isPattern: swiftType.includes("*"),
        find: () => findTypes(swiftKind, swiftType),
        hooksFor: (index, types) => {
          const hooks = types.flatMap((type) => this.resolveMethods(type, inputHooks[index]));
          if (hooks.length === 0) {
            const { method } = inputHooks[index];
            const reason = isMangledSwiftSymbol(method) ? ": the symbol isn't loaded or is no method of it" : "";
            logger.warn(`No hookable method of Swift ${swiftKind} '${swiftType}' matches ${method}${reason}${fromSource(source)}`);
          }
          return hooks.length > 0 ? hooks : null;
        },
        install: (hooks) => this.registerHooks(hooks, source),
        laterHooks,
      });
      indices.forEach((index, i) => (results[index] = resolutions[i]));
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
    return (swiftType as Class).$methods
      .filter((method) => method.type === "Method" || method.type === "Init")
      .map((method) => ({ name: withoutStatic(method.name), address: method.address, isStatic: method.name.startsWith("static ") }));
  }

  // Every overload of `swiftType` that matches the declaration
  private resolveMethods(swiftType: SwiftType, inputHook: SwiftHookDeclaration): SwiftHook[] {
    const typeName = qualifiedName(swiftType);
    const { decoderSettings } = inputHook;
    const hooks: SwiftHook[] = [];
    const bySymbol = isMangledSwiftSymbol(inputHook.method);
    for (const method of this.candidateMethods(swiftType, inputHook)) {
      const signature = parseSignature(method.name);
      if (!signature) {
        if (bySymbol || matchesSwiftMethodName(method.name, inputHook.method)) {
          logger.warn(
            `Skipping '${method.name}': the Swift bridge can't map the types of its arguments or return value, e.g. arrays or generic types`,
          );
        }
        continue;
      }
      if (!bySymbol && !matchesSwiftMethodDeclaration(signature, inputHook.method)) continue;
      if (countSwiftArguments(method.name) !== signature.argTypeNames.length) {
        logger.warn(`Skipping '${method.name}': the Swift bridge can't map the types of its arguments, e.g. arrays or generic types`);
        continue;
      }
      const floatingPoint = floatingPointType(signature, !returnsVoid(signature));
      if (floatingPoint) {
        logger.warn(
          `Skipping '${method.name}': the Swift bridge reads its '${floatingPoint}' from the wrong register, as it doesn't map floating-point types yet`,
        );
        continue;
      }
      const unmappable = unmappableType(signature, !returnsVoid(signature));
      if (unmappable) {
        logger.warn(`Skipping '${method.name}': the Swift bridge can't map its type '${unmappable}', e.g. an Objective-C class imported into Swift`);
        continue;
      }
      const libraryValue = libraryValueType(signature, !returnsVoid(signature));
      if (libraryValue) {
        logger.warn(
          `Skipping '${method.name}': '${libraryValue}' is a struct or enum of a library, which passes it by address unless it is @frozen, and frooky can't tell that yet`,
        );
        continue;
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
        params = signature.argTypeNames.map((type, i) => ({
          type,
          ...(signature.argLabels[i] && { name: signature.argLabels[i] }),
          direction: "in",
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
        ...(!returnsVoid(signature) && {
          returns: { type: signature.retTypeName, declaringClass: typeName, settings: inputHook.returns ?? decoderSettings },
        }),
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
    }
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
    if (installedHook.callerFilter) logger.debug(installedHook.callerFilter.describe());
  }

  // The hook's part of its method's listener. The bridge calls onLeave only when the method returns a value, so the
  // event of one that doesn't is recorded on enter.
  private createCallbacks(installedHook: Omit<InstalledSwiftHook, "enter" | "leave">): InstalledSwiftHook {
    const hookManager = this;
    const { hook, target } = installedHook;
    const recordsStackTrace = needsStackTrace(hook.hookSettings);

    const enter = (context: InvocationContext, args: RuntimeInstance[]): SwiftHookCall | undefined => {
      if (installedHook.callerFilter && !installedHook.callerFilter.matches(context.returnAddress)) {
        countFilteredCall(hook);
        return undefined;
      }
      const tid = enterHookCode();
      if (tid === undefined) return undefined;
      try {
        // only the methods of classes get `self` in that register; for structs and enums it holds no instance
        const self =
          hook.swiftKind === "class" && !hook.isStatic
            ? (context.context as unknown as Record<string, NativePointer>)[SWIFT_SELF_REGISTER]
            : undefined;
        const stackTrace = recordsStackTrace
          ? hookManager.stackTrace.build(hook.hookSettings, {
              ctx: context.context,
              unsafeContext: detectUnsafeContext(context.context),
              filterCallers: false,
            })
          : EMPTY_STACK_TRACE;
        const logTarget = hookManager.callLogTarget(target);
        const decodeStart = Date.now();
        const argsIn = installedHook.inArgDecoders.length > 0 ? hookManager.decodeArgs(args, installedHook.inArgDecoders, logTarget) : [];
        const call: SwiftHookCall = {
          logTarget,
          hashCode: self && !self.isNull() ? addressHashCode(self) : undefined,
          args,
          argsIn,
          stackTrace,
          decodeMs: Date.now() - decodeStart,
        };
        if (hook.returns) return call;
        hookManager.leave(installedHook, call, undefined);
      } catch (e) {
        hookManager.reportHookError(hook, e, `Decoder error during 'onEnter' argument decoding of ${target}`);
      } finally {
        leaveHookCode(tid);
      }
      return undefined;
    };

    const leave = (_context: InvocationContext, returnValue: RuntimeInstance, call: SwiftHookCall) => {
      const tid = enterHookCode();
      if (tid === undefined) return;
      try {
        hookManager.leave(installedHook, call, returnValue);
      } finally {
        leaveHookCode(tid);
      }
    };

    return { ...installedHook, enter, ...(hook.returns && { leave }) };
  }

  private leave(installedHook: Omit<InstalledSwiftHook, "enter" | "leave">, call: SwiftHookCall, returnValue: RuntimeInstance | undefined): void {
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
    const event = new SwiftHookEvent(hook, call.hashCode, decodedArgs, decodedRetValue, call.stackTrace);
    this.frookyAgent.addEventToLog(event, hook, call.decodeMs + Date.now() - decodeStart);
  }
}
