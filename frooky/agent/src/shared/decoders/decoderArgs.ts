import { DecoderArgValue, DecoderSettings } from "../frookySettings";
import { logger } from "../logger";

export type DecoderArgRole = "length" | "offset";

export const DECODER_ARG_ROLES: readonly DecoderArgRole[] = ["length", "offset"];

export const RETURN_VALUE_DECODER_ARG = "$ret";

export function decoderArgsOf(settings: Pick<DecoderSettings, DecoderArgRole>): Partial<Record<DecoderArgRole, DecoderArgValue>> {
  const decoderArgs: Partial<Record<DecoderArgRole, DecoderArgValue>> = {};
  for (const role of DECODER_ARG_ROLES) {
    const value = settings[role];
    if (value !== undefined) decoderArgs[role] = value;
  }
  return decoderArgs;
}

export type DecoderArgValues = Partial<Record<DecoderArgRole, unknown>>;

// Signals a negative count from the call itself (e.g. read returning -1), logged at debug instead of warn.
export class NegativeCountError extends Error {}

// Accepts decimal strings for 64-bit integer values (see NativeValueDecoder).
export function countArg(args: DecoderArgValues | undefined, role: DecoderArgRole): number | undefined {
  if (!args || !(role in args)) return undefined;
  const value = args[role];
  const count = typeof value === "number" ? value : typeof value === "string" && /^-?\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isInteger(count)) {
    throw Error(`'${role}' must be a non-negative integer, but it is: ${JSON.stringify(value)}`);
  }
  if (count < 0) {
    throw new NegativeCountError(`'${role}' is negative: ${JSON.stringify(value)}`);
  }
  return count;
}

export function logDecodeFailure(message: string, error: unknown): void {
  if (error instanceof NegativeCountError) {
    logger.debug(`${message}: ${error}`);
  } else {
    logger.warn(`${message}: ${error}`);
  }
}

export function sliceBounds(args: DecoderArgValues | undefined, total: number): { start: number; end: number } {
  const start = Math.min(countArg(args, "offset") ?? 0, total);
  const length = countArg(args, "length");
  return { start, end: length === undefined ? total : Math.min(start + length, total) };
}
