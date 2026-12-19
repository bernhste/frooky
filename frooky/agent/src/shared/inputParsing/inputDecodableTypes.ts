import { Param, RetType } from "../decoders/decodable";
import { DEFAULT_DECODE_AT, DEFAULT_BASE_DECODER_SETTINGS } from "../defaultValues";
import { BaseDecoderSettings, ConstantValues, DecoderName, DecoderSettings, NativeDecoderName } from "../frookySettings";
import { JavaValueType } from "./inputJavaNames";
import { InputParamSettings, InputReturnSettings, JavaConstants, normalizeValueSettings } from "./inputSettings";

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
export type ValueType = JavaValueType | NativeValueType | ObjcValueType | SwiftValueType;

/**
 * The name of a parameter or return value, shown in events and used by the `slice` of other parameters: an
 * identifier, e.g. `buf` or `out_len`. `$ret` is the return value and can't be used as a name.
 *
 * @pattern ^(?!\$ret$)[A-Za-z_$][A-Za-z0-9_$]*$
 * @public
 */
export type ValueName = string;

/**
 * A parameter declared as an object: its type, its name and its settings.
 *
 * @public
 */
export interface InputParamObject<
  T extends ValueType = ValueType,
  TDecoder extends DecoderName = DecoderName,
  TConstants = JavaConstants,
> extends InputParamSettings<TDecoder, TConstants> {
  /** Declared type, e.g. `int`, `java.lang.String`, `byte[]` or `char *`. */
  type: T;

  /** Name shown for the value in events. */
  name?: ValueName;
}

/**
 * A parameter in a hook file, normalized to a {@link Param}.
 *
 * | Case | Form                   | Example                                                        |
 * |------|------------------------|----------------------------------------------------------------|
 * | 1    | Type only              | `"java.lang.String"`                                           |
 * | 2    | Type + name            | `["java.lang.String", "value"]`                                |
 * | 3    | Type + settings        | `["int[]", { direction: "in", maxDepth: 5 }]`                  |
 * | 4    | Type + name + settings | `["byte[]", "encrypted", { direction: "in", maxLength: 32 }]`  |
 * | 5    | Object                 | `{ type: int, name: age, direction: "in", maxLength: 32 }`     |
 *
 * @public
 */
export type InputParam<T extends ValueType = ValueType, TDecoder extends DecoderName = DecoderName, TConstants = JavaConstants> =
  | T
  | [T, ValueName]
  | [T, InputParamSettings<TDecoder, TConstants>]
  | [T, ValueName, InputParamSettings<TDecoder, TConstants>]
  | InputParamObject<T, TDecoder, TConstants>;

type InputParamParts = { type?: string; name?: string; settings: InputParamSettings };

export function inputParamParts(
  input:
    string | [string, string | InputParamSettings] | [string, string, InputParamSettings] | ({ type?: string; name?: string } & InputParamSettings),
): InputParamParts {
  if (typeof input === "string") return { type: input, settings: {} };
  if (Array.isArray(input)) {
    if (input.length === 3) return { type: input[0], name: input[1], settings: input[2] };
    return typeof input[1] === "string" ? { type: input[0], name: input[1], settings: {} } : { type: input[0], settings: input[1] };
  }
  const { type, name, ...settings } = input;
  return { ...(type !== undefined && { type }), ...(name !== undefined && { name }), settings };
}

function normalizeInputParam(input: InputParam, decoderSettings: BaseDecoderSettings): Param {
  const { type, name, settings } = inputParamParts(input);
  const { direction, ...paramSettings } = settings;
  return {
    type: type!,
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
export interface InputNativeReturnSettings extends InputReturnSettings<NativeDecoderName, ConstantValues> {
  /**
   * Whether to add the `errno` of a call that failed, i.e. returned `-1` or `NULL`, as `returnValue.errno`, e.g.
   * `{ number: 2, name: ENOENT, message: No such file or directory }`. Default: `false`.
   */
  errno?: boolean;
}

/**
 * A return value declared as an object: its type, its name and its settings.
 *
 * @public
 */
export interface InputReturnObject extends InputNativeReturnSettings {
  /** Declared type, e.g. `int` or `char *`. */
  type: NativeValueType;

  /** Name shown for the value in events. */
  name?: ValueName;
}

/**
 * The return value of a native hook, normalized to a {@link RetType}.
 *
 * | Case | Form            | Example                          |
 * |------|-----------------|----------------------------------|
 * | 1    | Type only       | `"int"`                          |
 * | 2    | Type + settings | `["char *", { maxLength: 256 }]` |
 * | 3    | Object          | `{ type: int, errno: true }`     |
 *
 * @public
 */
export type InputReturn = NativeValueType | [NativeValueType, InputNativeReturnSettings] | InputReturnObject;

export function normalizeInputReturn(input: InputReturn, decoderSettings: BaseDecoderSettings = DEFAULT_BASE_DECODER_SETTINGS): RetType {
  const toRetType = (type: string, name?: string, { errno, ...settings }: InputNativeReturnSettings = {}): RetType => ({
    type,
    ...(name !== undefined && { name }),
    ...(errno && { errno }),
    settings: normalizeValueSettings(settings, decoderSettings),
  });

  if (typeof input === "string") {
    return toRetType(input);
  }
  if (Array.isArray(input)) {
    return toRetType(input[0], undefined, input[1]);
  }
  const { type, name, ...settings } = input;
  return toRetType(type, name, settings);
}

export function normalizeInputReturnSettings(
  input: InputReturnSettings,
  decoderSettings: BaseDecoderSettings = DEFAULT_BASE_DECODER_SETTINGS,
): DecoderSettings {
  return normalizeValueSettings(input, decoderSettings);
}
