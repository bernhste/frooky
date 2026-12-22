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
  installEarly: boolean;
}

/**
 * Limits of what is decoded, which the file, a hook collection, a hook, a parameter and a return value can set. Each
 * level passes them on to the levels inside it, which can override them.
 *
 * @public
 */
export interface DecodingLimits {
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
}

/**
 * Decoder settings that the file, a hook collection and a hook can set. Each level passes them on to the levels inside
 * it, which can override them.
 *
 * @public
 */
export interface BaseDecoderSettings extends DecodingLimits {
  /**
   * How byte buffers (`byte[]`, `ByteBuffer`, `Foundation.Data`, `NSData`, and native byte buffers with a `slice`) are
   * decoded: `"auto"` decodes printable UTF-8 text as a string and falls back to `"0x..."` hex, `"hex"` always decodes
   * as hex, and `"string"` always decodes as text (UTF-8, or ASCII with `.` for non-printable bytes). The `decoder` of
   * a parameter or return value wins over it. Default: `"auto"`.
   */
  byteFormat: ByteFormat;
}

/**
 * Settings that control how a parameter or return value is decoded: the inherited {@link BaseDecoderSettings} and what
 * only a single parameter or return value can have.
 */
export interface DecoderSettings extends BaseDecoderSettings {
  decoder?: DecoderName;
  decoderOptions?: DecoderOptions;
  slice?: Slice;
  argFilter?: ArgFilter;
  // `null` is a value that `set` can write, so only `undefined` means that the value isn't changed.
  set?: SetValue;
}

/**
 * Bytes that `set` writes, as a hex or Base64 string, e.g. `{ hex: "00ff" }` or `{ base64: "AAEC" }`.
 *
 * @public
 */
export type SetBytes = { hex: string } | { base64: string };

/**
 * A value that `set` writes: a number, a string, a boolean, `null`, bytes, a list, or the fields of a map.
 *
 * @public
 */
export type SetValue = number | string | boolean | null | SetBytes | SetValue[] | { [field: string]: SetValue };

/**
 * The names of the values of an integer, e.g. `{ AF_INET: 2, AF_INET6: 10 }`.
 *
 * @minProperties 1
 * @public
 */
export type ConstantValues = Record<string, number>;

/**
 * Java hooks: the `static final` fields of a class, which name the values of an integer.
 *
 * @minProperties 1
 * @public
 */
export interface JavaConstantFields {
  /**
   * The class with the fields, e.g. `javax.crypto.Cipher` or `android.os.Build.VERSION_CODES`. Only the fields of the
   * type of the value are used. Default: the hooked class.
   *
   * @pattern ^[^\s./;\[\]<>():,\x00-\x1f\x7f-\x9f]+(\.[^\s./;\[\]<>():,\x00-\x1f\x7f-\x9f]+)*$
   */
  class?: string;

  /**
   * A pattern for the names of the fields, in which `*` matches any characters, e.g. `*_MODE`. Default: all fields.
   *
   * @pattern ^[A-Za-z0-9_$*]+$
   */
  fields?: string;
}

/**
 * iOS: a C enum or option set of Apple's, which names the values of an integer. The agent never gets it: the host,
 * or the build of an agent with its hook files, replaces it by the {@link ConstantValues} of the enum.
 *
 * @public
 */
export interface SdkEnum {
  /**
   * The name in C, e.g. `LAPolicy` or `NSDataWritingOptions`, or in Swift, e.g. `URLRequest.CachePolicy`.
   *
   * @pattern ^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$
   */
  enum: string;
}

export interface DecoderOptions extends JavaConstantFields {
  constants?: ConstantValues;
}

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
 * `hashCode`, `constant`, `bitmask`) and `getters`. See docs/decoders.md.
 *
 * @public
 */
export type JavaDecoderName = "string" | "base64" | "hex" | "hashCode" | "constant" | "bitmask" | "getters";

/**
 * Decoders of native hooks that decode an integer bitmask with built-in constants, like `decoder: bitmask`.
 *
 * @public
 */
export type NativeBitmaskPresetName = "openFlags" | "mmapProt" | "mmapFlags" | "dlopenFlags" | "socketType";

/**
 * Decoders of native hooks that decode an integer with built-in constants, like `decoder: constant`.
 *
 * @public
 */
export type NativeConstantsPresetName = "socketDomain";

/**
 * Decoders of native hooks, selected with `decoder:`: the decoders of every platform (`string`, `base64`, `hex`,
 * `constant`, `bitmask`), `utf16`, `fd`, `sockaddr`, `nullTerminatedArray` and the presets. `hashCode` decodes an
 * object of Java (`jobject`) or of iOS (`id`, `CFTypeRef`) as its class and id. See docs/decoders.md.
 *
 * @public
 */
export type NativeDecoderName =
  | "string"
  | "base64"
  | "hex"
  | "hashCode"
  | "utf16"
  | "fd"
  | "sockaddr"
  | "constant"
  | "bitmask"
  | "nullTerminatedArray"
  | NativeBitmaskPresetName
  | NativeConstantsPresetName;

/**
 * Decoders of Objective-C hooks, selected with `decoder:`: `string` decodes an `NSData` as UTF-8 text and any other
 * object as its `-description`, `hex` and `base64` the bytes of an `NSData`, `hashCode` an object as its class and id,
 * and `constant` and `bitmask` an integer. Values of C types (e.g. `int`, `char *`) also take the decoders of native
 * hooks. See docs/decoders-objc.md.
 *
 * @public
 */
export type ObjcDecoderName = "string" | "base64" | "hex" | "hashCode" | "constant" | "bitmask";

/**
 * Decoders accepted in Objective-C hooks: Objective-C object decoders plus native decoders for C-typed values.
 *
 * @public
 */
export type ObjcValueDecoderName = ObjcDecoderName | NativeDecoderName;

/**
 * Decoders of Swift hooks, selected with `decoder:`: `string` decodes a `Foundation.Data` (or `Optional<Foundation.Data>`)
 * as UTF-8 text and any other value as a `Swift.String`, `hex` and `base64` decode a `Foundation.Data` or `Swift.String`
 * (and `hex` numbers as their bits), `hashCode` decodes a class instance as its class and id, and `constant` and
 * `bitmask` decode an integer or imported C enum/option set. See docs/decoders-swift.md.
 *
 * @public
 */
export type SwiftDecoderName = "string" | "base64" | "hex" | "hashCode" | "constant" | "bitmask";

/**
 * Name of a decoder of any platform. A hook accepts only the decoders of its kind.
 *
 * @public
 */
export type DecoderName = JavaDecoderName | NativeDecoderName | ObjcDecoderName | SwiftDecoderName;

/**
 * The decoders without `constant` and `bitmask` by name alone, for values whose type in the hook file can't be an enum of
 * Apple's: those of native hooks, and the return values of Objective-C and Swift hooks, which name no type.
 */
export type WithoutBareConstants<TDecoder extends DecoderName> = Exclude<TDecoder, "constant" | "bitmask">;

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
   * NUL-terminated string, else one element. If the caller of a native function passes a negative length for a text, it is
   * read up to its terminator.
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
