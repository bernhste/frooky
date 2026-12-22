import type { Direction } from "../decoders/decodable";
import type {
  ArgFilter,
  BaseDecoderSettings,
  ConstantValues,
  DecoderName,
  DecoderOptions,
  DecoderSettings,
  DecodingLimits,
  FrookySettings,
  HookSettings,
  JavaConstantFields,
  SdkEnum,
  SetValue,
  Slice,
} from "../frookySettings";

/**
 * Settings of the file, a hook collection or a hook. Every field is optional; missing fields are inherited.
 *
 * @public
 */
export interface InputSettings extends Partial<HookSettings>, Partial<BaseDecoderSettings> {}

/**
 * The decoder `constant` with its constants.
 *
 * @public
 */
export interface InputConstantDecoder<TConstants = ConstantValues> {
  /** Decodes an integer as the name of its constant, e.g. `{ AF_INET: 2, AF_INET6: 10 }`. */
  constant: TConstants;
}

/**
 * The decoder `bitmask` with its constants.
 *
 * @public
 */
export interface InputBitmaskDecoder<TConstants = ConstantValues> {
  /** Decodes an integer as the names of the constants whose bits are set, e.g. `{ O_CREAT: 0x40, O_TRUNC: 0x200 }`. */
  bitmask: TConstants;
}

/**
 * The constants of `constant` and `bitmask` in Java hooks: their names and values, or the fields of a class.
 *
 * @public
 */
export type JavaConstants = ConstantValues | JavaConstantFields;

/**
 * The constants of `constant` and `bitmask` in the other hooks: their names and values, or on iOS an enum of Apple's.
 *
 * @public
 */
export type EnumConstants = ConstantValues | SdkEnum;

/**
 * A decoder: its name, or `constant` or `bitmask` with its constants.
 *
 * @public
 */
export type InputDecoder<TDecoder extends DecoderName = DecoderName, TConstants = JavaConstants | EnumConstants> =
  TDecoder | InputConstantDecoder<TConstants> | InputBitmaskDecoder<TConstants>;

/**
 * How a return value is decoded. Every field is optional; missing limits are inherited.
 *
 * @public
 */
export interface InputReturnSettings<
  TDecoder extends DecoderName = DecoderName,
  TConstants = JavaConstants | EnumConstants,
> extends Partial<DecodingLimits> {
  /**
   * The decoder to use instead of the one chosen from the type, e.g. `hex`, or
   * `{ constant: { AF_INET: 2 } }`. Java, native, Objective-C and Swift hooks each have their own decoders, see
   * docs/decoders.md.
   */
  decoder?: InputDecoder<TDecoder, TConstants>;

  /**
   * The value the app gets instead of this one, e.g. `false`, `0`, `"text"` or `{ hex: "00ff" }`. The call still
   * runs, and the event shows the replaced one as `originalValue`. Only applies when the filters of the hook match. A
   * native pointer takes `~` (NULL), text or bytes, which frooky writes into the memory the caller passed with
   * `direction: out` or `inout`. Not supported by Swift hooks and for some types, which log a warning instead, see
   * docs/set-values.md.
   */
  set?: SetValue;
}

/**
 * The return value of a Java, Objective-C or Swift method: its settings, or the long form with them in `settings`. frooky
 * finds the type itself.
 *
 * @public
 */
export type InputMethodReturn<TDecoder extends DecoderName = DecoderName, TConstants = JavaConstants | EnumConstants> =
  InputReturnSettings<TDecoder, TConstants> | { settings: InputReturnSettings<TDecoder, TConstants> };

/**
 * How a parameter is decoded. Every field is optional; missing limits are inherited.
 *
 * @public
 */
export interface InputParamSettings<
  TDecoder extends DecoderName = DecoderName,
  TConstants = JavaConstants | EnumConstants,
> extends InputReturnSettings<TDecoder, TConstants> {
  /** When the parameter is decoded. Default: `"in"`. */
  direction?: Direction;

  /**
   * The part of an array, a buffer or a string that holds the data, e.g. `{ length: len }` or
   * `{ offset: off, length: len }`. On a value without parts, e.g. an `int`, frooky skips the hook.
   */
  slice?: Slice;

  /**
   * Only records the call if the decoded value matches: `{ equals: 7 }`, `{ min: 1, max: 1024 }`,
   * `{ startsWith: button_ }`, `{ contains: token }` or `{ matches: "^(GET|POST)$" }`, or the opposite with `{ not: { equals: 7 } }`. A list matches if one of its elements
   * does, an object if one of its fields does.
   */
  argFilter?: ArgFilter;
}

// Compares with undefined, as `callerFilter: null` removes an inherited filter.
function override<T extends object>(inherited: T, settings: InputSettings): T {
  const entries = Object.entries(inherited).map(([key, value]) => {
    const own = settings[key as keyof InputSettings];
    return [key, own === undefined ? value : own];
  });
  return Object.fromEntries(entries) as T;
}

export function mergeSettings(inherited: FrookySettings, settings: InputSettings = {}): FrookySettings {
  return {
    hookSettings: override(inherited.hookSettings, settings),
    decoderSettings: override(inherited.decoderSettings, settings),
  };
}

// A map can have constants of the names `class`, `fields` and `enum`, whose values are numbers.
function isConstantValues(constants: JavaConstants | EnumConstants): constants is ConstantValues {
  return Object.values(constants).every((value) => typeof value === "number");
}

function decoderOptionsOf(constants: JavaConstants | EnumConstants): DecoderOptions {
  if (isConstantValues(constants)) return { constants };
  if ("enum" in constants) throw new Error(`the host didn't replace the enum '${constants.enum}' by its constants`);
  return constants;
}

function normalizeDecoder(decoder: InputDecoder): Pick<DecoderSettings, "decoder" | "decoderOptions"> {
  if (typeof decoder === "string") return { decoder };
  const [name, constants] = "constant" in decoder ? (["constant", decoder.constant] as const) : (["bitmask", decoder.bitmask] as const);
  return { decoder: name, decoderOptions: decoderOptionsOf(constants) };
}

export function normalizeValueSettings(
  { decoder, ...settings }: Omit<InputParamSettings, "direction">,
  decoderSettings: BaseDecoderSettings,
): DecoderSettings {
  return { ...decoderSettings, ...settings, ...(decoder !== undefined && normalizeDecoder(decoder)) };
}

// A hook written as its name or as `[name, settings]`, in its detailed form.
export function toHookDetails<TDetails extends { settings?: InputSettings }>(
  inputHook: string | [string, InputSettings] | TDetails,
  withName: (name: string) => TDetails,
): TDetails {
  if (typeof inputHook === "string") return withName(inputHook);
  if (Array.isArray(inputHook)) return { ...withName(inputHook[0]), settings: inputHook[1] };
  return inputHook;
}
