import { BaseDecoderOptions, BaseDecoderSettings, HookSettings, SwiftDecoderName } from "../frookySettings";
import { SwiftHookDeclaration, SwiftParamDeclaration, SwiftTypeKind } from "../hook/hookDeclaration";
import { inputParamParts, normalizeInputReturnSettings, SwiftValueType, ValueName } from "./inputDecodableTypes";
import { InputDecoderSettings, InputHookSettings, InputParamSettings, InputReturnSettings, normalizeHookShorthand } from "./inputSettings";

/**
 * A Swift method: its name, e.g. `authenticate`, which hooks every overload, or its name with the argument labels as
 * in the Swift documentation, e.g. `authenticate(user:password:)`, which hooks only that overload (`_` for an
 * unlabeled argument). A `*` in the name matches any characters, e.g. `load*`. Or the mangled symbol of one method,
 * e.g. `$s5MyApp14LoginViewModelC12authenticate4user8passwordSbSS_SStF`, also with a leading `_` as in a Mach-O
 * symbol table; it also finds methods that aren't in a class's vtable, e.g. `final` ones.
 *
 * @pattern ^([A-Za-z_*][A-Za-z0-9_*]*(\(([A-Za-z_][A-Za-z0-9_]*:)*\))?|_?(\$[sS]|_T0)[A-Za-z0-9_$]+)$
 * @public
 */
export type SwiftMethodName = string;

/**
 * The name of a Swift type, optionally qualified with its module, e.g. `LoginViewModel` or `MyApp.LoginViewModel`. A
 * `*` matches any characters of the module-qualified name, e.g. `MyApp.*ViewModel`.
 *
 * @pattern ^[A-Za-z_*][A-Za-z0-9_.*]*$
 * @public
 */
export type SwiftTypeName = string;

/**
 * A parameter of a Swift method declared as an object. Every field is optional, so `{}` stands for an argument decoded
 * as without `params`.
 *
 * @public
 */
export interface InputSwiftParamObject extends InputParamSettings<SwiftDecoderName, BaseDecoderOptions> {
  /**
   * The parameter's type, e.g. `String`, `[Int]`, `Int?` or `MyApp.Credentials`. Only the overloads whose parameter has
   * this type are hooked. Default: the type in the method's symbol.
   */
  type?: SwiftValueType;

  /** Name shown for the value in events. Default: the argument label. */
  name?: ValueName;
}

/**
 * A parameter of a Swift method: its type, a `[type, name]`, `[type, settings]` or `[type, name, settings]` tuple, or
 * an object, which can leave out the type.
 *
 * @public
 */
export type InputSwiftParam =
  | SwiftValueType
  | [SwiftValueType, ValueName]
  | [SwiftValueType, InputParamSettings<SwiftDecoderName, BaseDecoderOptions>]
  | [SwiftValueType, ValueName, InputParamSettings<SwiftDecoderName, BaseDecoderOptions>]
  | InputSwiftParamObject;

/**
 * Detailed declaration of a Swift method hook.
 *
 * @public
 */
export interface InputSwiftHookDetails {
  /** The method, e.g. `authenticate`, `authenticate(user:password:)` or a mangled symbol such as `$s5MyApp...F`. */
  method: SwiftMethodName;

  /**
   * Parameters of the method, in order, without the implicit `self`. Without them, every argument is decoded by its
   * type in the method's symbol and named by its argument label. Declared parameters name the values, set their
   * decoders and select the overloads with their types; there must be one per argument of the method.
   */
  params?: InputSwiftParam[];

  /** Decoder settings for the return value. The return type is read from the method's symbol; no type is declared. */
  returns?: InputReturnSettings<SwiftDecoderName, BaseDecoderOptions>;

  /** Hook settings for this method. Override the collection's settings. */
  hookSettings?: InputHookSettings;

  /** Decoder settings for this method. Override the collection's settings. */
  decoderSettings?: InputDecoderSettings<SwiftDecoderName>;
}

/**
 * A Swift method hook: a method, a `[method, decoderSettings]` tuple, or a detailed declaration.
 *
 * @public
 */
export type InputSwiftHook = SwiftMethodName | [SwiftMethodName, InputDecoderSettings<SwiftDecoderName>] | InputSwiftHookDetails;

/**
 * Fields of every Swift hook collection.
 *
 * @public
 */
export interface InputSwiftHookCollectionBase {
  /** Methods to hook. */
  hooks: InputSwiftHook[];

  /** Hook settings for all hooks in this collection. */
  hookSettings?: InputHookSettings;

  /** Decoder settings for all hooks in this collection. */
  decoderSettings?: InputDecoderSettings<SwiftDecoderName>;
}

/**
 * Collection of hooks on methods of one Swift class. Its methods are found in the class's vtable.
 *
 * @public
 */
export interface InputSwiftClassHookCollection extends InputSwiftHookCollectionBase {
  /** The class to hook, e.g. `MyApp.LoginViewModel`. */
  swiftClass: SwiftTypeName;
}

/**
 * Collection of hooks on methods of one Swift struct. Its methods are found by their symbols, so the app's symbols
 * must not be stripped.
 *
 * @public
 */
export interface InputSwiftStructHookCollection extends InputSwiftHookCollectionBase {
  /** The struct to hook, e.g. `MyApp.Credentials`. */
  swiftStruct: SwiftTypeName;
}

/**
 * Collection of hooks on methods of one Swift enum. Its methods are found by their symbols, so the app's symbols must
 * not be stripped.
 *
 * @public
 */
export interface InputSwiftEnumHookCollection extends InputSwiftHookCollectionBase {
  /** The enum to hook, e.g. `MyApp.LoginState`. */
  swiftEnum: SwiftTypeName;
}

/**
 * Collection of hooks on methods of one Swift class, struct or enum.
 *
 * @public
 */
export type InputSwiftHookCollection = InputSwiftClassHookCollection | InputSwiftStructHookCollection | InputSwiftEnumHookCollection;

export function isSwiftHookCollection(hookCollection: object): hookCollection is InputSwiftHookCollection {
  return "swiftClass" in hookCollection || "swiftStruct" in hookCollection || "swiftEnum" in hookCollection;
}

export function swiftTypeOf(hookCollection: InputSwiftHookCollection): { kind: SwiftTypeKind; name: string } {
  if ("swiftClass" in hookCollection) return { kind: "class", name: hookCollection.swiftClass };
  if ("swiftStruct" in hookCollection) return { kind: "struct", name: hookCollection.swiftStruct };
  return { kind: "enum", name: hookCollection.swiftEnum };
}

export function describeSwiftTarget(swiftType: string, method: string): string {
  return `${swiftType}.${method}`;
}

export function normalizeInputSwiftParams(inputs: InputSwiftParam[], decoderSettings: BaseDecoderSettings): SwiftParamDeclaration[] {
  return inputs.map((input) => {
    const { type, name, settings } = inputParamParts(input);
    const { direction, ...paramSettings } = settings;
    return {
      ...(type !== undefined && { type }),
      ...(name !== undefined && { name }),
      ...(direction !== undefined && { direction }),
      settings: { ...decoderSettings, ...paramSettings },
    };
  });
}

// Strip the Mach-O leading `_` so `_$s...` and `$s...` produce the same fingerprint.
function normalizeSwiftMethod(method: string): string {
  const trimmed = method.trim();
  return trimmed.startsWith("_$") ? trimmed.slice(1) : trimmed;
}

export function normalizeSwiftHook(
  swiftType: { kind: SwiftTypeKind; name: string },
  inputHook: InputSwiftHook,
  hookSettings: HookSettings,
  decoderSettings: BaseDecoderSettings,
): SwiftHookDeclaration {
  const owner = { swiftType: swiftType.name, swiftKind: swiftType.kind };
  return normalizeHookShorthand(
    inputHook,
    hookSettings,
    decoderSettings,
    (method, hookSettings, decoderSettings) => ({ ...owner, method: normalizeSwiftMethod(method), hookSettings, decoderSettings }),
    (details, hookSettings, decoderSettings) => ({
      ...owner,
      method: normalizeSwiftMethod(details.method),
      ...(details.params && { params: normalizeInputSwiftParams(details.params, decoderSettings) }),
      ...(details.returns && { returns: normalizeInputReturnSettings(details.returns, decoderSettings) }),
      hookSettings,
      decoderSettings,
    }),
  );
}
