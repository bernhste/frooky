/**
 * Settings that control how a hook captures events.
 *
 * @public
 */
export interface HookSettings {
  /**
   * Maximum number of stack frames captured per event, a whole number. Default: `5`.
   *
   * @minimum 0
   * @asType integer
   */
  maxStackFrames: number;

  /**
   * Whether to capture native (C/C++) stack frames. Default: `false`.
   */
  nativeStackTrace: boolean;

  /**
   * Whether to capture the Java stack frames that led to the call. Android only. Default: `false`.
   */
  javaStackTrace: boolean;

  /**
   * Only captures the call if its caller matches: `{ startsWith: com.myapp. }`, `{ equals: libapp.so }`,
   * `{ contains: MastgTest }` or `{ matches: "^lib(app|crypto)\\.so$" }`, or the opposite with `{ not: { equals: libapp.so } }`.
   * Java hooks compare the methods on the Java stack as `<class>.<method>`, where one match is enough, e.g.
   * `com.myapp.Api.Client.send` or `com.myapp.Api.$init`. Native, Objective-C and Swift hooks compare the name of the
   * module that called the function or method directly, e.g. `libapp.so` or `MyApp`. `null` is no filter, e.g. to remove
   * an inherited one. Default: `null`.
   */
  callerFilter: CallerFilter | null;

  /**
   * Whether native hooks are installed before `targetReady`, the point in a spawned app's startup at which the app's
   * own code is loaded and about to run. By default they wait for it, as hooks can deadlock the runtime while it
   * starts. When `true`, they are installed at spawn, or while the linker loads their module, before its constructors
   * and `JNI_OnLoad` run, e.g. to observe anti-tampering checks. Give high-frequency libc functions a `callerFilter`.
   * Only matters when spawning (`-f`) an Android app; on iOS, every hook is installed right away. Default: `false`.
   */
  early: boolean;
}

/**
 * Decoder settings that the file, a hook collection, a hook, a parameter and a return value can set. Each level passes
 * them on to the levels inside it, which can override them.
 *
 * @public
 */
export interface BaseDecoderSettings<TDecoder extends DecoderName = DecoderName> {
  /**
   * Maximum number of nested levels decoded, a whole number. Default: `10`.
   *
   * @minimum 1
   * @asType integer
   */
  maxDepth: number;

  /**
   * Maximum number of elements decoded per array, list or map. A whole number. Default: `100`.
   *
   * @minimum 1
   * @asType integer
   */
  maxItems: number;

  /**
   * Maximum number of characters decoded per text, or bytes per buffer, also for each text or buffer in a list or map. A
   * whole number. Default: `1000`.
   *
   * @minimum 1
   * @asType integer
   */
  maxLength: number;

  /**
   * How byte buffers (`byte[]`, `ByteBuffer`, `Foundation.Data`, `NSData`, and native byte buffers with a `slice`) are
   * decoded: `"auto"` decodes printable UTF-8 text as a string and falls back to `"0x..."` hex, `"hex"` always decodes
   * as hex, and `"string"` always decodes as text (UTF-8, or ASCII with `.` for non-printable bytes). Default:
   * `"auto"`.
   */
  byteFormat: ByteFormat;

  /**
   * Name of the decoder to use instead of the one chosen from the declared type. Java, native, Objective-C and Swift
   * hooks each have their own decoders, see {@link JavaDecoderName}, {@link NativeDecoderName},
   * {@link ObjcDecoderName} and {@link SwiftDecoderName}.
   */
  decoder?: TDecoder;
}

/**
 * Settings that control how a parameter or return value is decoded: the {@link BaseDecoderSettings} and the settings
 * that only a single parameter or return value can have.
 *
 * @public
 */
export interface DecoderSettings extends BaseDecoderSettings {
  /**
   * The part of an array, a buffer or a string that holds the data, e.g. `{ length: len }` or
   * `{ offset: off, length: len }`. Parameters only; on a value without parts, e.g. an `int`, frooky skips the hook.
   */
  slice?: Slice;

  /**
   * Options of the decoder selected with `decoder:`, e.g. `{ constants: { O_CREAT: 0x40 } }`. Each decoder accepts some
   * options; any other option makes the hook invalid.
   */
  decoderOptions?: DecoderOptions;

  /**
   * Only records the call if the decoded value matches: `{ equals: 7 }`, `{ min: 1, max: 1024 }`,
   * `{ startsWith: button_ }`, `{ contains: token }` or `{ matches: "^(GET|POST)$" }`, or the opposite with `{ not: { equals: 7 } }`. A list matches if one of its elements
   * does, an object if one of its fields does. Parameters only.
   */
  argFilter?: ArgFilter;
}

/**
 * Options of a decoder, set with `decoderOptions:` next to `decoder:`.
 *
 * @public
 */
export interface BaseDecoderOptions {
  /**
   * Names of the values of an integer, e.g. `{ O_CREAT: 0x40 }`, for `decoder: constants` and `decoder: bitmask`. In Java
   * hooks, it can't be combined with `class` and `fields`.
   */
  constants?: Record<string, number>;
}

/**
 * Options of a decoder, set with `decoderOptions:` next to `decoder:`.
 *
 * @public
 */
export interface JavaDecoderOptions extends BaseDecoderOptions {
  /**
   * Java hooks: the class whose `static final` fields are the constants of `decoder: constants` and `decoder: bitmask`,
   * e.g. `javax.crypto.Cipher` or `android.os.Build.VERSION_CODES`. Only the fields of the type of the value are used. Default: the hooked class.
   *
   * @pattern ^[^\s./;\[\]<>():,\x00-\x1f\x7f-\x9f]+(\.[^\s./;\[\]<>():,\x00-\x1f\x7f-\x9f]+)*$
   */
  class?: string;

  /**
   * Java hooks: a pattern for the names of the fields of `class` (or of the hooked class) that are the constants, in
   * which `*` matches any characters, e.g. `*_MODE`. Default: all fields.
   *
   * @pattern ^[A-Za-z0-9_$*]+$
   */
  fields?: string;
}

/**
 * Options of a decoder, set with `decoderOptions:` next to `decoder:`.
 *
 * @public
 */
export type DecoderOptions = JavaDecoderOptions;

/**
 * How byte buffers (`byte[]`, `ByteBuffer`, `Foundation.Data`, `NSData`, and native byte buffers with a `slice`) are
 * decoded: `"auto"` decodes printable UTF-8 text as a string and falls back to `"0x..."` hex, `"hex"` always decodes
 * as hex, and `"string"` always decodes as text (UTF-8, or ASCII with `.` for non-printable bytes).
 *
 * @public
 */
export type ByteFormat = "auto" | "hex" | "string";

/**
 * Decoders of Java hooks, selected with `decoder:`: the decoders of every platform (`string`, `base64`, `hex`,
 * `constants`, `bitmask`) and `getters` and `hashCode`. See docs/decoders.md.
 *
 * @public
 */
export type JavaDecoderName = "string" | "base64" | "hex" | "hashCode" | "constants" | "bitmask" | "getters";

/**
 * Decoders of native hooks that decode an integer bitmask with built-in constants, like `decoder: bitmask`.
 *
 * @public
 */
export type NativeBitmaskPresetName = "openFlags" | "mmapProt" | "mmapFlags" | "dlopenFlags" | "socketType";

/**
 * Decoders of native hooks that decode an integer with built-in constants, like `decoder: constants`.
 *
 * @public
 */
export type NativeConstantsPresetName = "socketDomain";

/**
 * Decoders of native hooks accepted on parameters, selected with `decoder:` (`errno` is only set once the call returns).
 *
 * @public
 */
export type NativeParamDecoderName =
  | "string"
  | "base64"
  | "hex"
  | "utf16"
  | "fd"
  | "sockaddr"
  | "constants"
  | "bitmask"
  | "nullTerminatedArray"
  | NativeBitmaskPresetName
  | NativeConstantsPresetName;

/**
 * Decoders of native hooks, selected with `decoder:`: the decoders of every platform (`string`, `base64`, `hex`,
 * `constants`, `bitmask`), `utf16`, `errno`, `fd`, `sockaddr`, `nullTerminatedArray` and the presets. See docs/decoders.md.
 *
 * @public
 */
export type NativeDecoderName = NativeParamDecoderName | "errno";

/**
 * Decoders of Objective-C hooks, selected with `decoder:`: `string` decodes an `NSData` as UTF-8 text and any other
 * object as its `-description`, `hex` and `base64` the bytes of an `NSData`, and `constants` and `bitmask` an integer.
 * Values of C types (e.g. `int`, `char *`) also take the decoders of native hooks. See docs/decoders-objc.md.
 *
 * @public
 */
export type ObjcDecoderName = "string" | "base64" | "hex" | "constants" | "bitmask";

/**
 * Decoders accepted in Objective-C hook collections and return values: Objective-C object decoders plus native decoders
 * for C-typed values.
 *
 * @public
 */
export type ObjcValueDecoderName = ObjcDecoderName | NativeDecoderName;

/**
 * Decoders accepted on Objective-C parameters: Objective-C object decoders plus native parameter decoders for C-typed
 * values (`errno` is return-only).
 *
 * @public
 */
export type ObjcParamDecoderName = ObjcDecoderName | NativeParamDecoderName;

/**
 * Decoders of Swift hooks, selected with `decoder:`: `string` decodes a `Foundation.Data` (or `Optional<Foundation.Data>`)
 * as UTF-8 text and any other value as a `Swift.String`, `hex` and `base64` decode a `Foundation.Data` or `Swift.String`
 * (and `hex` numbers as their bits), and `constants` and `bitmask` decode an integer or imported C enum/option set.
 * See docs/decoders-swift.md.
 *
 * @public
 */
export type SwiftDecoderName = "string" | "base64" | "hex" | "constants" | "bitmask";

/**
 * Name of a decoder of any platform. A hook accepts only the decoders of its kind.
 *
 * @public
 */
export type DecoderName = JavaDecoderName | NativeDecoderName | ObjcDecoderName | SwiftDecoderName;

/**
 * A number in a hook file. Beyond ±(2^53 - 1), JavaScript numbers aren't exact: write such a value as text, e.g.
 * `equals: "9223372036854775807"`.
 *
 * @minimum -9007199254740991
 * @maximum 9007199254740991
 * @public
 */
export type ExactNumber = number;

/**
 * The value is this text, number or boolean.
 *
 * @public
 */
export interface EqualsCondition {
  /** The whole value, e.g. `7` or `"AES/ECB/PKCS5Padding"`. Quote a whole number beyond 2^53. */
  equals: string | ExactNumber | boolean;
}

/**
 * The value is a number from `min` to `max`. Either can be left out.
 *
 * @minProperties 1
 * @public
 */
export interface RangeCondition {
  /** The smallest number that matches. */
  min?: ExactNumber;

  /** The largest number that matches. */
  max?: ExactNumber;
}

/**
 * The value starts with this text.
 *
 * @public
 */
export interface StartsWithCondition {
  /**
   * The text the value starts with, case-sensitive.
   *
   * @minLength 1
   */
  startsWith: string;
}

/**
 * The value contains this text.
 *
 * @public
 */
export interface ContainsCondition {
  /**
   * The text to look for, case-sensitive.
   *
   * @minLength 1
   */
  contains: string;
}

/**
 * The value matches this regular expression.
 *
 * @public
 */
export interface MatchesCondition {
  /**
   * A JavaScript regular expression, which matches anywhere in the value unless it uses `^` and `$`.
   *
   * @minLength 1
   */
  matches: string;
}

/**
 * One condition on the decoded value of an argument.
 *
 * @public
 */
export type ArgFilterCondition = EqualsCondition | RangeCondition | StartsWithCondition | ContainsCondition | MatchesCondition;

/**
 * The opposite of a condition.
 *
 * @public
 */
export interface NotCondition<TCondition> {
  /** Records the calls that this condition wouldn't record. */
  not: TCondition;
}

/**
 * Which values of an argument are recorded: one condition, or `not` with one condition.
 *
 * @public
 */
export type ArgFilter = ArgFilterCondition | NotCondition<ArgFilterCondition>;

/**
 * The caller has this name.
 *
 * @public
 */
export interface CallerEqualsCondition {
  /**
   * The whole name of a module, e.g. `libapp.so`, or of a Java method, e.g. `com.myapp.Api.send`.
   *
   * @minLength 1
   */
  equals: string;
}

/**
 * One condition on the name of a caller.
 *
 * @public
 */
export type CallerFilterCondition = CallerEqualsCondition | StartsWithCondition | ContainsCondition | MatchesCondition;

/**
 * Whose calls are recorded: one condition, or `not` with one condition.
 *
 * @public
 */
export type CallerFilter = CallerFilterCondition | NotCondition<CallerFilterCondition>;

/**
 * The name of another parameter as `length` or `offset` of a `slice`, or `$ret` for the return value (only for a
 * parameter with `direction: out`).
 *
 * @pattern ^(\$ret|[A-Za-z_$][A-Za-z0-9_$]*)$
 * @public
 */
export type DecoderArgName = string;

/**
 * A fixed number of elements as `length` or `offset` of a `slice`: a whole number, not negative.
 *
 * @minimum 0
 * @asType integer
 * @public
 */
export type DecoderArgCount = number;

/**
 * The value of `length` or `offset` of a `slice`: the name of another parameter, `$ret` for the return value (only for a
 * parameter
 * with `direction: out`), or a number.
 *
 * @public
 */
export type DecoderArgValue = DecoderArgName | DecoderArgCount;

/**
 * The part of an array, a buffer or a string that holds the data. Its values come from the call, while `maxLength` and
 * `maxItems` limit the output. At least one of the two is needed.
 *
 * @minProperties 1
 * @public
 */
export interface Slice {
  /**
   * How many elements the data has, e.g. bytes of a buffer or elements of an array: the name of another parameter, `$ret`
   * for the return value (only with `direction: out`), or a number. Default: up to the end of a Java array or of a
   * NUL-terminated string, else one element.
   */
  length?: DecoderArgValue;

  /**
   * How many elements to skip before the data, e.g. where it starts in a Java `byte[]`: the name of another parameter,
   * `$ret` for the return value (only with `direction: out`), or a number. Default: `0`.
   */
  offset?: DecoderArgValue;
}

export interface FrookySettings {
  hookSettings: HookSettings;
  decoderSettings: BaseDecoderSettings;
}
