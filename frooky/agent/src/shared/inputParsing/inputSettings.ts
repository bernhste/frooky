import { Direction } from "../decoders/decodable";
import {
  BaseDecoderOptions,
  BaseDecoderSettings,
  DecoderArgValue,
  DecoderName,
  DecoderOptions,
  FilterPattern,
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
 * Decoder settings of the file, a hook collection or a hook. Every field is optional; missing fields are inherited.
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
   * Filter patterns matched against the decoded value: numeric comparisons (`> 100`, `>= 0`, `< 10`, `<= 50`, `== 42`,
   * `!= -1`) against numbers, or regular expressions against strings and numbers. The event is only captured if at least
   * one matches. Lists, booleans and `null` always pass.
   */
  argFilter?: FilterPattern[];
}

export function mergeCollectionSettings(
  hookCollection: { hookSettings?: InputHookSettings; decoderSettings?: InputDecoderSettings },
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
