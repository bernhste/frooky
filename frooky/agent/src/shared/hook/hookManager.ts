import { FrookyAgent } from "../../FrookyAgent";
import { Decoder } from "../decoders/baseDecoder";
import { Direction, Param, RetType } from "../decoders/decodable";
import { DecodedValue } from "../decoders/decodedValue";
import { DecoderResolver } from "../decoders/decoderResolver";
import { withItemBudget } from "../decoders/recursiveDecoder";
import { CrashHookLookup } from "../crashReporter";
import { DecoderArgRole, decoderArgsOf, DecoderArgValues, RETURN_VALUE_DECODER_ARG } from "../decoders/decoderArgs";
import { logger } from "../logger";
import { logTypeName } from "../logTypeName";
import { PlatformStackTrace } from "../platformStackTrace";
import { FilterMismatchError, previewValue } from "../utils";
import { ArgMatcher, compileArgFilter } from "./argFilter";
import { countFilteredCall, Hook } from "./hook";

export type ParamDecoder<TValue> = {
  decoder: Decoder<TValue>;
  argIndex: number;
  direction: Direction;
  name?: string;
  decoderArgs?: Partial<Record<DecoderArgRole, DecoderArgSource<TValue>>>;
  matchesArgFilter?: ArgMatcher;
};

export type DecoderArgSource<TValue> =
  { kind: "param"; name: string; index: number; decoder: Decoder<TValue> } | { kind: "returnValue" } | { kind: "number"; value: number };

export type DecodedArgs = {
  in?: DecodedValue[];
  out?: DecodedValue[];
};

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

export abstract class HookManager<TDeclaration, THook extends Hook, TValue> {
  private callCount = 0;

  constructor(
    private readonly decoderResolver: DecoderResolver<TValue>,
    protected readonly stackTrace: PlatformStackTrace,
    protected readonly frookyAgent: FrookyAgent,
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
  public abstract registerHooks(hooks: THook[], source?: string): number;
  public abstract unregisterHooks(hooks: THook[]): void;
  public abstract describeInstalledHook(hook: THook): string | undefined;
  public abstract otherHooksOnSameFunction(hook: THook): THook[];
  // Override when hooks modify runtime state that script unload does not revert (e.g. Java replacements, Objective-C swizzles).
  public async prepareDetach(): Promise<void> {}
  // Override when hooks patch or allocate native code so the crash reporter can attribute faults to installed hooks.
  public crashHookLookup(): CrashHookLookup | undefined {
    return undefined;
  }

  protected resolveParamDecoders(params: Param[]): ParamDecoder<TValue>[] {
    return params.map((param: Param, paramIndex: number) => {
      const { direction, ...paramDecodable } = param;
      const paramDecoder: ParamDecoder<TValue> = {
        decoder: this.decoderResolver.resolveDecoder(paramDecodable),
        argIndex: paramIndex,
        direction: param.direction,
        name: param.name,
        decoderArgs: this.resolveDecoderArgSources(param, params),
        matchesArgFilter: param.settings.argFilter && compileArgFilter(param.settings.argFilter),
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

  protected resolveArgDecoders(params: Param[] | undefined): { in: ParamDecoder<TValue>[]; out: ParamDecoder<TValue>[] } {
    if (!params) return { in: [], out: [] };
    const argDecoders = this.resolveParamDecoders(params);
    return {
      in: argDecoders.filter((argDecoder) => argDecoder.direction === "in" || argDecoder.direction === "inout"),
      out: argDecoders
        .filter((argDecoder) => argDecoder.direction === "out" || argDecoder.direction === "inout")
        // The callee may change an inout argument, so only its value on entry decides whether the call is recorded.
        .map((argDecoder) => (argDecoder.direction === "inout" ? { ...argDecoder, matchesArgFilter: undefined } : argDecoder)),
    };
  }

  private resolveDecoderArgSources(param: Param, params: Param[]): ParamDecoder<TValue>["decoderArgs"] {
    const decoderArgs = decoderArgsOf(param.settings);
    if (Object.keys(decoderArgs).length === 0) return undefined;
    const sources: Partial<Record<DecoderArgRole, DecoderArgSource<TValue>>> = {};
    for (const [role, value] of Object.entries(decoderArgs) as [DecoderArgRole, string | number][]) {
      if (typeof value === "number") {
        sources[role] = { kind: "number", value };
      } else if (value === RETURN_VALUE_DECODER_ARG) {
        sources[role] = { kind: "returnValue" };
      } else {
        const index = params.findIndex((p) => p.name === value);
        if (index === -1) throw Error(`'${role}: ${value}' of param '${param.name ?? logTypeName(param.type)}' names no parameter of the hook`);
        // Use the referenced param's own settings rather than the referencing buffer's decoder settings.
        const decoder = this.decoderResolver.resolveDecoder({ type: params[index].type, settings: params[index].settings });
        sources[role] = { kind: "param", name: value, index, decoder };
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
    const decodedValue = withItemBudget(() => decoder.decode(value, args));
    if (logger.isEnabled("debug")) {
      logger.debug(`Decoded ${what} (${logTypeName(decoder.declaredType)}, ${decoder.decoderName}): ${previewValue(decodedValue.value)}`);
    }
    return decodedValue;
  }

  // Throws FilterMismatchError if an argument fails its argFilter.
  protected decodeArgs(args: TValue[], paramDecoders: ParamDecoder<TValue>[], target: string = "hook", returnValue?: DecodedValue): DecodedValue[] {
    const decodedArgs: DecodedValue[] = [];
    const debug = logger.isEnabled("debug");
    for (const paramDecoder of paramDecoders) {
      const param = debug ? `${target} param #${paramDecoder.argIndex}${paramDecoder.name ? ` '${paramDecoder.name}'` : ""}` : target;
      const decoderArgValues = paramDecoder.decoderArgs ? this.decodeDecoderArgs(paramDecoder.decoderArgs, args, param, returnValue) : undefined;
      const decodedValue = this.decodeValue(paramDecoder.decoder, args[paramDecoder.argIndex], param, decoderArgValues);
      if (paramDecoder.matchesArgFilter?.(decodedValue.value) === false) throw FilterMismatchError.INSTANCE;
      decodedArgs.push(decodedValue);
    }

    return decodedArgs;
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
        const what = logger.isEnabled("debug") ? `'${role}: ${source.name}' of ${param}` : param;
        values[role] = this.decodeValue(source.decoder, args[source.index], what).value;
      }
    }
    return values;
  }
}
