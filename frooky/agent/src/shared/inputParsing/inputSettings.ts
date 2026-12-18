import { Direction } from "../decoders/decodable";
import {
  ArgFilter,
  BaseDecoderOptions,
  BaseDecoderSettings,
  DecoderArgValue,
  DecoderName,
  DecoderOptions,
  FrookySettings,
  HookSettings,
} from "../frookySettings";

/**
 * Hook settings in a hook file. Every field is optional; missing fields are inherited.
 *
 * @public
 */
export type InputHookSettings = Partial<HookSettings>;

/**
 * Decoder settings of the file or a hook collection, which apply to values of every type and so have no `decoder`. Every
 * field is optional; missing fields are inherited.
 *
 * @public
 */
export type InputDefaultDecoderSettings = Omit<Partial<BaseDecoderSettings>, "decoder">;

/**
 * Decoder settings of a hook. Every field is optional; missing fields are inherited.
 *
 * @public
 */
export type InputDecoderSettings<TDecoder extends DecoderName = DecoderName> = Partial<BaseDecoderSettings<TDecoder>>;

/**
 * Decoder settings of a return value. Every field is optional; missing fields are inherited.
 *
 * @public
 */
export interface InputReturnSettings<
  TDecoder extends DecoderName = DecoderName,
  TOptions extends BaseDecoderOptions = DecoderOptions,
> extends InputDecoderSettings<TDecoder> {
  /**
   * Options of the decoder selected with `decoder:`, e.g. `{ constants: { O_CREAT: 0x40 } }`. Each decoder accepts some
   * options; any other option makes the hook invalid.
   */
  decoderOptions?: TOptions;
}

/**
 * Settings of a single parameter. Every field is optional; missing fields are inherited.
 *
 * @public
 */
export interface InputParamSettings<
  TDecoder extends DecoderName = DecoderName,
  TOptions extends BaseDecoderOptions = DecoderOptions,
> extends InputReturnSettings<TDecoder, TOptions> {
  /** When the parameter is decoded. Default: `"in"`. */
  direction?: Direction;

  /**
   * How many elements to decode, e.g. the number of bytes of a buffer or of elements of an array: the name of another
   * parameter, `$ret` for the return value (only with `direction: out`), or a number. A decoder that doesn't accept a
   * length makes the hook invalid.
   */
  length?: DecoderArgValue;

  /**
   * How many elements to skip before decoding, e.g. where a slice starts in a Java `byte[]`: the name of another
   * parameter, `$ret` for the return value (only with `direction: out`), or a number. A decoder that doesn't accept an
   * offset makes the hook invalid.
   */
  offset?: DecoderArgValue;

  /**
   * Only records the call if the decoded value matches: `{ equals: 7 }`, `{ min: 1, max: 1024 }`,
   * `{ startsWith: button_ }`, `{ contains: token }` or `{ matches: "^(GET|POST)$" }`, or the opposite with `{ not: { equals: 7 } }`. A list matches if one of its elements
   * does, an object if one of its fields does.
   */
  argFilter?: ArgFilter;
}

export function mergeCollectionSettings(
  hookCollection: { hookSettings?: InputHookSettings; decoderSettings?: InputDefaultDecoderSettings },
  settings: FrookySettings,
): FrookySettings {
  return {
    hookSettings: { ...settings.hookSettings, ...hookCollection.hookSettings },
    decoderSettings: { ...settings.decoderSettings, ...hookCollection.decoderSettings },
  };
}

export function normalizeHookShorthand<
  TDecoder extends DecoderName,
  TDetails extends { hookSettings?: InputHookSettings; decoderSettings?: InputDecoderSettings<TDecoder> },
  TResult,
>(
  inputHook: string | [string, InputDecoderSettings<TDecoder>] | TDetails,
  hookSettings: HookSettings,
  decoderSettings: BaseDecoderSettings,
  fromTarget: (name: string, hookSettings: HookSettings, decoderSettings: BaseDecoderSettings) => TResult,
  fromDetails: (details: TDetails, hookSettings: HookSettings, decoderSettings: BaseDecoderSettings) => TResult,
): TResult {
  if (typeof inputHook === "string") {
    return fromTarget(inputHook, hookSettings, decoderSettings);
  }
  if (Array.isArray(inputHook)) {
    const [name, inlineDecoderSettings] = inputHook;
    return fromTarget(name, hookSettings, { ...decoderSettings, ...inlineDecoderSettings });
  }
  const mergedHookSettings = inputHook.hookSettings ? { ...hookSettings, ...inputHook.hookSettings } : hookSettings;
  const mergedDecoderSettings = inputHook.decoderSettings ? { ...decoderSettings, ...inputHook.decoderSettings } : decoderSettings;
  return fromDetails(inputHook, mergedHookSettings, mergedDecoderSettings);
}
