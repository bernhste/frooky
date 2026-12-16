import { Param, RetType } from "../decoders/decodable";
import { DEFAULT_DECODE_AT, DEFAULT_BASE_DECODER_SETTINGS } from "../defaultValues";
import { BaseDecoderOptions, BaseDecoderSettings, DecoderName, DecoderOptions, DecoderSettings, NativeDecoderName } from "../frookySettings";
import { InputParamSettings, InputReturnSettings } from "./inputSettings";

/**
 * A Java type descriptor: a primitive or a class by its name with dots, or an array by its JVM descriptor, e.g. `int`,
 * `java.lang.String`, `[B` or `[Ljava.lang.String;`.
 *
 * @pattern ^(?:\[+(?:[ZBCSIJFD]|L[^\s./;\[\]<>():,\x00-\x1f\x7f-\x9f]+(?:\.[^\s./;\[\]<>():,\x00-\x1f\x7f-\x9f]+)*;)|[^\s./;\[\]<>():,\x00-\x1f\x7f-\x9f]+(?:\.[^\s./;\[\]<>():,\x00-\x1f\x7f-\x9f]+)*)$
 * @public
 */
export type JavaValueType = string;

/**
 * A C type, e.g. `int`, `const char *` or `char *const []`.
 *
 * @pattern ^[A-Za-z_](?:[A-Za-z0-9_ :*&<>,\[\]]*[A-Za-z0-9_*&>\]])?$
 * @public
 */
export type NativeValueType = string;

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
 * The name of a parameter or return value, shown in events and used by `length` and `offset` of other parameters: an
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
  TOptions extends BaseDecoderOptions = DecoderOptions,
> extends InputParamSettings<TDecoder, TOptions> {
  /** Declared type, e.g. `int`, `java.lang.String`, `[B` or `char *`. */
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
 * | 3    | Type + settings        | `["[I", { direction: "in", maxDepth: 5 }]`                     |
 * | 4    | Type + name + settings | `["[B", "encryptedOutput", { direction: "in", maxItems: 32 }]` |
 * | 5    | Object                 | `{ type: int, name: age, direction: "in", maxItems: 32 }`      |
 *
 * @public
 */
export type InputParam<
  T extends ValueType = ValueType,
  TDecoder extends DecoderName = DecoderName,
  TOptions extends BaseDecoderOptions = DecoderOptions,
> =
  | T
  | [T, ValueName]
  | [T, InputParamSettings<TDecoder, TOptions>]
  | [T, ValueName, InputParamSettings<TDecoder, TOptions>]
  | InputParamObject<T, TDecoder, TOptions>;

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
    settings: { ...decoderSettings, ...paramSettings },
  };
}

export function normalizeInputParams(inputs: InputParam[], decoderSettings: BaseDecoderSettings = DEFAULT_BASE_DECODER_SETTINGS): Param[] {
  return inputs.map((input) => normalizeInputParam(input, decoderSettings));
}

/**
 * A return value declared as an object: its type, its name and its decoder settings.
 *
 * @public
 */
export interface InputReturnObject extends InputReturnSettings<NativeDecoderName, BaseDecoderOptions> {
  /** Declared type, e.g. `int` or `char *`. */
  type: NativeValueType;

  /** Name shown for the value in events. */
  name?: ValueName;
}

/**
 * The return value of a native hook, normalized to a {@link RetType}.
 *
 * | Case | Form                    | Example                         |
 * |------|-------------------------|---------------------------------|
 * | 1    | Type only               | `"int"`                         |
 * | 2    | Type + decoder settings | `["char *", { maxItems: 256 }]` |
 * | 3    | Object                  | `{ type: int, decoder: errno }` |
 *
 * @public
 */
export type InputReturn = NativeValueType | [NativeValueType, InputReturnSettings<NativeDecoderName, BaseDecoderOptions>] | InputReturnObject;

export function normalizeInputReturn(input: InputReturn, decoderSettings: BaseDecoderSettings = DEFAULT_BASE_DECODER_SETTINGS): RetType {
  const toRetType = (type: string, name?: string, settings: InputReturnSettings = {}): RetType => ({
    type,
    ...(name !== undefined && { name }),
    settings: { ...decoderSettings, ...settings },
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
  return { ...decoderSettings, ...input };
}
