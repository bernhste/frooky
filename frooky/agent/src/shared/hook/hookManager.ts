import type { AgentContext } from "./agentContext";
import type { Decoder } from "../decoders/baseDecoder";
import type { Direction, Param, RetType } from "../decoders/decodable";
import type { DecodedValue } from "../decoders/decodedValue";
import type { DecoderResolver } from "../decoders/decoderResolver";
import { decodeWithItemBudget } from "../decoders/recursiveDecoder";
import type { CrashHookLookup } from "../crashReporter";
import type { DecoderArgRole, DecoderArgValues } from "../decoders/decoderArgs";
import { decoderArgsOf, RETURN_VALUE_DECODER_ARG } from "../decoders/decoderArgs";
import { logger } from "../logger";
import { describeTypedValue, logTypeName } from "../logTypeName";
import type { PlatformStackTrace } from "../platformStackTrace";
import { errorMessage, FilterMismatchError, previewValue } from "../utils";
import type { ArgMatcher } from "./argFilter";
import { compileArgFilter } from "./argFilter";
import type { Hook } from "./hook";
import { countFilteredCall } from "./hook";
import { withSetValue } from "./setValue";

export type ParamDecoder<TValue> = {
  decoder: Decoder<TValue>;
  argIndex: number;
  direction: Direction;
  name?: string;
  decoderArgs?: Partial<Record<DecoderArgRole, DecoderArgSource<TValue>>>;
  matchesArgFilter?: ArgMatcher;
};

export type DecoderArgSource<TValue> =
  | { kind: "param"; name: string; index: number; decoder: Decoder<TValue>; negativeMeansTerminated?: boolean }
  | { kind: "returnValue" }
  | { kind: "number"; value: number };

export type Waiting<T> = { waiting: Promise<T> };

// Sync result if resolved immediately, else a promise settling at targetReady with the result or Waiting.
export type Resolution<T> = T | Promise<T | Waiting<T>>;

// Records hooks a manager installed after Resolution settled (e.g. late-loaded modules or class loaders), indexed by
// resolveHooks() declaration. `onRemoved` registers a cleanup callback invoked when the declaration is removed (or right
// away if already removed).
export type LaterHooks<T extends readonly unknown[]> = {
  wanted: (index: number) => boolean;
  installed: (index: number, hooks: T, hookedCount?: number) => void;
  onRemoved: (index: number, cancel: () => void) => void;
};

export function isWaiting<T>(value: T | Waiting<T>): value is Waiting<T> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && "waiting" in value;
}

function assertSliceable({ type, name, settings }: Param, { sliceRoles }: Decoder<unknown>, roles: DecoderArgRole[]): void {
  const unsupported = roles.find((role) => !sliceRoles.includes(role));
  if (!unsupported) return;
  const target = `${describeTypedValue(type, name)}${settings.decoder ? ` with 'decoder: ${settings.decoder}'` : ""}`;
  throw Error(
    sliceRoles.length === 0
      ? `'slice' doesn't work on ${target}, only on arrays, buffers and pointers. To shorten the output, use 'maxLength' or 'maxItems'`
      : `'slice.${unsupported}' doesn't work on ${target}, only 'slice.${sliceRoles[0]}'`,
  );
}

export abstract class HookManager<TDeclaration, THook extends Hook, TValue> {
  private callCount = 0;

  constructor(
    private readonly decoderResolver: DecoderResolver<TValue>,
    protected readonly stackTrace: PlatformStackTrace,
    protected readonly frookyAgent: AgentContext,
  ) {}

  // Returns one Resolution per declaration (index-aligned). Immediate results are uninstalled and registered by the
  // caller; deferred lookups may install synchronously on the loading/app thread before settling, and report matches
  // found after settling via `laterHooks.installed()` without the caller registering them again.
  public abstract resolveHooks(
    declarations: TDeclaration[],
    source?: string,
    laterHooks?: LaterHooks<THook[]>,
  ): Promise<Resolution<THook[] | null>[]>;
  // Idempotent: skips hooks already installed by a deferred lookup while still counting them as hooked.
  public registerHooks(hooks: THook[], source?: string): number {
    // Before the first of them can record a call, also when a lookup installs them on a thread of the app.
    this.frookyAgent.tagHooks?.(hooks, source);
    return this.installHooks(hooks, source);
  }
  protected abstract installHooks(hooks: THook[], source?: string): number;
  public abstract unregisterHooks(hooks: THook[]): void;
  public abstract describeInstalledHook(hook: THook): string | undefined;
  // The fields that name the hooked method or function in the output, or undefined if the hook isn't installed.
  public hookTarget(hook: THook, fridaTypes: boolean): Record<string, unknown> | undefined {
    return this.describeInstalledHook(hook) === undefined ? undefined : this.targetOf(hook, fridaTypes);
  }
  protected abstract targetOf(hook: THook, fridaTypes: boolean): Record<string, unknown>;
  public abstract otherHooksOnSameFunction(hook: THook): THook[];
  // Override when hooks modify runtime state that script unload does not revert (e.g. Java replacements, Objective-C swizzles).
  public async prepareDetach(): Promise<void> {}
  // Override when hooks patch or allocate native code so the crash reporter can attribute faults to installed hooks.
  public crashHookLookup(): CrashHookLookup | undefined {
    return undefined;
  }

  protected resolveParamDecoders(params: Param[], returns?: RetType): ParamDecoder<TValue>[] {
    return params.map((param: Param, paramIndex: number) => {
      const { direction, ...paramDecodable } = param;
      const decoder = this.decoderResolver.resolveDecoder(paramDecodable);
      const paramDecoder: ParamDecoder<TValue> = {
        decoder,
        argIndex: paramIndex,
        direction: param.direction,
        name: param.name,
        decoderArgs: this.resolveDecoderArgSources(param, decoder, params, returns),
        matchesArgFilter: param.settings.argFilter && compileArgFilter(param.settings.argFilter, param.settings.decoderOptions?.constants),
      };
      if (logger.isEnabled("debug")) {
        logger.debug(
          `Decoder for param '${logTypeName(param.type)} ${param.name}' resolved: ${JSON.stringify({ ...paramDecoder, decoder: paramDecoder.decoder.decoderName, settings: param.settings }, null, 2)}`,
        );
      }
      return paramDecoder;
    });
  }

  protected reportHookError(hook: THook, e: unknown, message: string): void {
    if (e instanceof FilterMismatchError) countFilteredCall(hook);
    else logger.error(`${message}: ${e}`);
  }

  protected resolveArgDecoders(params: Param[] | undefined, returns?: RetType): { in: ParamDecoder<TValue>[]; out: ParamDecoder<TValue>[] } {
    if (!params) return { in: [], out: [] };
    const argDecoders = this.resolveParamDecoders(params, returns);
    return {
      in: argDecoders.filter((argDecoder) => argDecoder.direction === "in" || argDecoder.direction === "inout"),
      out: argDecoders
        .filter((argDecoder) => argDecoder.direction === "out" || argDecoder.direction === "inout")
        // The callee may change an inout argument, so only its value on entry decides whether the call is recorded.
        .map((argDecoder) => (argDecoder.direction === "inout" ? { ...argDecoder, matchesArgFilter: undefined } : argDecoder)),
    };
  }

  private resolveDecoderArgSources(
    param: Param,
    decoder: Decoder<TValue>,
    params: Param[],
    returns: RetType | undefined,
  ): ParamDecoder<TValue>["decoderArgs"] {
    const decoderArgs = decoderArgsOf(param.settings);
    if (Object.keys(decoderArgs).length === 0) return undefined;
    assertSliceable(param, decoder, Object.keys(decoderArgs) as DecoderArgRole[]);
    const sources: Partial<Record<DecoderArgRole, DecoderArgSource<TValue>>> = {};
    for (const [role, value] of Object.entries(decoderArgs) as [DecoderArgRole, string | number][]) {
      if (typeof value === "number") {
        sources[role] = { kind: "number", value };
      } else if (value === RETURN_VALUE_DECODER_ARG) {
        const setting = `'slice.${role}: ${value}' of param '${param.name ?? logTypeName(param.type)}'`;
        if (param.direction !== "out") throw Error(`${setting} needs 'direction: out', as the return value only exists after the call`);
        if (!returns || returns.type === "void") throw Error(`${setting} needs a return value, which a native hook declares with 'returns'`);
        sources[role] = { kind: "returnValue" };
      } else {
        const index = params.findIndex((p) => p.name === value);
        if (index === -1) throw Error(`'slice.${role}: ${value}' of param '${param.name ?? logTypeName(param.type)}' names no parameter of the hook`);
        // Use the referenced param's own settings rather than the referencing buffer's decoder settings.
        const { type, cType, settings } = params[index];
        // The caller of a C API passes e.g. -1 for text up to its terminator. A negative length from the callee is an error.
        const negativeMeansTerminated = role === "length" && param.direction === "in" && decoder.isTerminatedText;
        sources[role] = {
          kind: "param",
          name: value,
          index,
          decoder: this.decoderResolver.resolveDecoder({ type, cType, settings }),
          negativeMeansTerminated,
        };
      }
    }
    return sources;
  }

  protected resolveRetTypeDecoder(returns: RetType): Decoder<TValue> {
    return this.decoderResolver.resolveDecoder(returns);
  }

  // Host colors debug logs by `[call N]` since other calls interleave between onEnter and onLeave.
  protected callLogTarget(target: string): string {
    return logger.isEnabled("debug") ? `[call ${++this.callCount}] ${target}` : target;
  }

  protected returnValueTarget(logTarget: string): string {
    return logger.isEnabled("debug") ? `${logTarget} return value` : logTarget;
  }

  protected decodeValue(decoder: Decoder<TValue>, value: TValue, what: string, args?: DecoderArgValues): DecodedValue {
    const decodedValue = decodeWithItemBudget(decoder, value, args);
    if (logger.isEnabled("debug")) {
      logger.debug(`Decoded ${what} (${logTypeName(decoder.declaredType)}, ${decoder.decoderName}): ${previewValue(decodedValue.value)}`);
    }
    return decodedValue;
  }

  // Decodes the arguments with an argFilter first, so that a dropped call doesn't decode the others. Throws
  // FilterMismatchError if one fails its filter. `filteredArgs` are those that decodeFilteredArgs() has decoded already.
  protected decodeArgs(
    args: TValue[],
    paramDecoders: ParamDecoder<TValue>[],
    target: string = "hook",
    returnValue?: DecodedValue,
    filteredArgs = this.decodeFilteredArgs(args, paramDecoders, target, returnValue),
  ): DecodedValue[] {
    const decodedArgs: DecodedValue[] = [];
    for (let i = 0; i < paramDecoders.length; i++) {
      decodedArgs.push(filteredArgs?.[i] ?? this.decodeArg(args, paramDecoders[i], target, returnValue));
    }
    return decodedArgs;
  }

  // The decoded arguments with an argFilter, by the index of their decoder, or undefined if none has one.
  protected decodeFilteredArgs(
    args: TValue[],
    paramDecoders: ParamDecoder<TValue>[],
    target: string,
    returnValue?: DecodedValue,
  ): (DecodedValue | undefined)[] | undefined {
    let filteredArgs: (DecodedValue | undefined)[] | undefined;
    for (let i = 0; i < paramDecoders.length; i++) {
      const { matchesArgFilter } = paramDecoders[i];
      if (!matchesArgFilter) continue;
      const decodedValue = this.decodeArg(args, paramDecoders[i], target, returnValue);
      if (!matchesArgFilter(decodedValue.value)) throw FilterMismatchError.INSTANCE;
      (filteredArgs ??= new Array(paramDecoders.length))[i] = decodedValue;
    }
    return filteredArgs;
  }

  protected decodeArg(args: TValue[], paramDecoder: ParamDecoder<TValue>, target: string, returnValue?: DecodedValue): DecodedValue {
    const { decoder, argIndex, name, decoderArgs } = paramDecoder;
    const param = logger.isEnabled("debug") ? `${target} param #${argIndex}${name ? ` '${name}'` : ""}` : target;
    const decoderArgValues = decoderArgs ? this.decodeDecoderArgs(decoderArgs, args, param, returnValue) : undefined;
    return this.decodeValue(decoder, args[argIndex], param, decoderArgValues);
  }

  // The app already has the new value, so the event keeps the original one if the new one can't be decoded.
  protected withDecodedSetValue<T extends DecodedValue>(decoded: T, decode: () => DecodedValue, what: string): T {
    let setDecoded: DecodedValue | undefined;
    try {
      setDecoded = decode();
    } catch (e) {
      logger.debug(`Failed to decode the set value of ${what}: ${errorMessage(e)}`);
    }
    return withSetValue(decoded, setDecoded);
  }

  // Decodes the arguments that `set` changed again. Takes all arguments, because a `slice` reads the length from another one.
  protected withChangedArgs(
    decoded: DecodedValue[],
    paramDecoders: readonly ParamDecoder<TValue>[],
    args: TValue[],
    logTarget: string,
    changedParams: ReadonlySet<number>,
    returnValue?: DecodedValue,
  ): DecodedValue[] {
    return decoded.map((value, index) => {
      const paramDecoder = paramDecoders[index];
      if (!paramDecoder || !changedParams.has(paramDecoder.argIndex)) return value;
      return this.withDecodedSetValue(
        value,
        () => this.decodeArg(args, paramDecoder, logTarget, returnValue),
        `${logTarget} param #${paramDecoder.argIndex}`,
      );
    });
  }

  private decodeDecoderArgs(
    sources: Partial<Record<DecoderArgRole, DecoderArgSource<TValue>>>,
    args: TValue[],
    param: string,
    returnValue?: DecodedValue,
  ): DecoderArgValues {
    const values: DecoderArgValues = {};
    for (const [role, source] of Object.entries(sources) as [DecoderArgRole, DecoderArgSource<TValue>][]) {
      if (source.kind === "number") {
        values[role] = source.value;
      } else if (source.kind === "returnValue") {
        values[role] = returnValue?.value;
      } else {
        const what = logger.isEnabled("debug") ? `'slice.${role}: ${source.name}' of ${param}` : param;
        const { value } = this.decodeValue(source.decoder, args[source.index], what);
        if (!(source.negativeMeansTerminated && Number(value) < 0)) values[role] = value;
      }
    }
    return values;
  }
}
