import type { Param, RetType } from "../decoders/decodable";
import { DEFAULT_DECODE_AT, DEFAULT_BASE_DECODER_SETTINGS } from "../defaultValues";
import type { BaseDecoderSettings, DecoderName, DecoderSettings, NativeDecoderName, WithoutBareConstants } from "../frookySettings";
import type { JavaValueType } from "./inputJavaNames";
import type { EnumConstants, InputMethodReturn, InputParamSettings, InputReturnSettings, JavaConstants } from "./inputSettings";
import { normalizeValueSettings } from "./inputSettings";

/**
 * A C type, e.g. `int`, `const char *` or `char *const []`.
 *
 * @pattern ^[A-Za-z_](?:[A-Za-z0-9_ :*&<>,\[\]]*[A-Za-z0-9_*&>\]])?$
 * @public
 */
export type NativeValueType = string;

/**
 * The name of a C type without a pointer, e.g. `GLfloat` or `enum log_level`.
 *
 * @pattern ^[A-Za-z_](?:[A-Za-z0-9_ :<>,]*[A-Za-z0-9_>])?$
 * @public
 */
export type NativeTypeName = string;

/**
 * An Objective-C type as written in Apple's documentation, e.g. `id`, `NSString *`, `BOOL`, `NSInteger` or
 * `const char *`.
 *
 * @pattern ^[A-Za-z_](?:[A-Za-z0-9_ :*&<>,\[\]]*[A-Za-z0-9_*&>\]])?$
 * @public
 */
export type ObjcValueType = string;

/**
 * A Swift type, e.g. `Swift.String`, `String`, `[Int]` or `MyApp.Credentials`.
 *
 * @pattern ^[^\s\x00-\x1f\x7f-\x9f](?:[^\x00-\x1f\x7f-\x9f]*[^\s\x00-\x1f\x7f-\x9f])?$
 * @public
 */
export type SwiftValueType = string;

/**
 * The declared type of a parameter or return value.
 *
 * @public
 */
export type ValueType = JavaValueType;

/**
 * The name of a parameter or return value, shown in events and used by the `slice` of other parameters: an
 * identifier, e.g. `buf` or `out_len`. `$ret` is the return value and can't be used as a name.
 *
 * @pattern ^(?!\$ret$)[A-Za-z_$][A-Za-z0-9_$]*$
 * @public
 */
export type ValueName = string;

/**
 * A parameter or return value in its long form: what it is, and its settings.
 *
 * @public
 */
export interface InputValueObject<T extends ValueType, TSettings> {
  /** Declared type, e.g. `int`, `java.lang.String`, `byte[]` or `char *`. */
  type: T;

  /** Name shown for the value in events. */
  name?: ValueName;

  /** Settings for this value only. */
  settings?: TSettings;
}

/**
 * A parameter or return value. The short forms leave out the names of the keys, and what isn't needed.
 *
 * | Case | Form                   | Example                                                       |
 * |------|------------------------|---------------------------------------------------------------|
 * | 1    | Type only              | `"java.lang.String"`                                          |
 * | 2    | Type + name            | `["java.lang.String", "value"]`                               |
 * | 3    | Type + settings        | `["int[]", { direction: "in", maxDepth: 5 }]`                 |
 * | 4    | Type + name + settings | `["byte[]", "encrypted", { direction: "in", maxLength: 32 }]` |
 * | 5    | Long form              | `{ type: int, name: age, settings: { maxLength: 32 } }`       |
 *
 * @public
 */
export type InputValue<T extends ValueType, TSettings> =
  T | [T, ValueName] | [T, TSettings] | [T, ValueName, TSettings] | InputValueObject<T, TSettings>;

/**
 * A parameter in a hook file, normalized to a {@link Param}.
 *
 * @public
 */
export type InputParam<
  T extends ValueType = ValueType,
  TDecoder extends DecoderName = DecoderName,
  TConstants = JavaConstants | EnumConstants,
> = InputValue<T, InputParamSettings<TDecoder, TConstants>>;

export function inputValueParts<TSettings extends object>(
  input: InputValue<string, TSettings>,
): { type: string; name?: string; settings: Partial<TSettings> } {
  if (typeof input === "string") return { type: input, settings: {} };
  if (!Array.isArray(input)) return { ...input, settings: input.settings ?? {} };
  if (input.length === 3) return { type: input[0], name: input[1], settings: input[2] };
  return typeof input[1] === "string" ? { type: input[0], name: input[1], settings: {} } : { type: input[0], settings: input[1] };
}

// `params: [int, fd]` lists two types, but `fd` can be meant as the name of the `int`.
export function paramNameHint(params: readonly { type: string; name?: string }[]): string | undefined {
  if (params.length !== 2 || params.some(({ name }) => name !== undefined)) return undefined;
  const [type, name] = params.map((param) => param.type);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return undefined;
  return `If '${name}' is the name of the parameter, write 'params: [[${/^[\w.]+$/.test(type) ? type : `"${type}"`}, ${name}]]'.`;
}

function normalizeInputParam(input: InputParam, decoderSettings: BaseDecoderSettings): Param {
  const { type, name, settings } = inputValueParts(input);
  const { direction, ...paramSettings } = settings;
  return {
    type,
    ...(name !== undefined && { name }),
    direction: direction ?? DEFAULT_DECODE_AT,
    settings: normalizeValueSettings(paramSettings, decoderSettings),
  };
}

export function normalizeInputParams(inputs: InputParam[], decoderSettings: BaseDecoderSettings = DEFAULT_BASE_DECODER_SETTINGS): Param[] {
  return inputs.map((input) => normalizeInputParam(input, decoderSettings));
}

/**
 * Settings of the return value of a native hook. Every field is optional; missing decoder settings are inherited.
 *
 * @public
 */
export interface InputNativeReturnSettings extends InputReturnSettings<WithoutBareConstants<NativeDecoderName>, EnumConstants> {
  /**
   * Whether to add the `errno` of a call that failed, i.e. returned `-1` or `NULL`, as `returnValue.errno`, e.g.
   * `{ number: 2, name: ENOENT, message: No such file or directory }`. Default: `false`.
   */
  errno?: boolean;
}

/**
 * The return value of a native hook, in the same forms as a parameter. Normalized to a {@link RetType}.
 *
 * @public
 */
export type InputReturn = InputValue<NativeValueType, InputNativeReturnSettings>;

export function normalizeInputReturn(input: InputReturn, decoderSettings: BaseDecoderSettings = DEFAULT_BASE_DECODER_SETTINGS): RetType {
  const { type, name, settings } = inputValueParts(input);
  const { errno, ...returnSettings } = settings;
  return {
    type,
    ...(name !== undefined && { name }),
    ...(errno && { errno }),
    settings: normalizeValueSettings(returnSettings, decoderSettings),
  };
}

export function normalizeInputMethodReturn(
  input: InputMethodReturn,
  decoderSettings: BaseDecoderSettings = DEFAULT_BASE_DECODER_SETTINGS,
): DecoderSettings {
  return normalizeValueSettings("settings" in input ? input.settings : input, decoderSettings);
}
