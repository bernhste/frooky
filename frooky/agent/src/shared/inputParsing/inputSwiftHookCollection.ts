import { BaseDecoderSettings, FrookySettings, HookSettings } from "../frookySettings";
import { SwiftHookDeclaration, SwiftTypeKind } from "../hook/hookDeclaration";
import { InputParam, normalizeInputParams, normalizeInputReturnSettings, SwiftValueType } from "./inputDecodableTypes";
import { InputDecoderSettings, InputHookSettings, InputReturnSettings } from "./inputSettings";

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
 * Detailed declaration of a Swift method hook.
 *
 * @public
 */
export interface InputSwiftHookDetails {
  /** The method, e.g. `authenticate`, `authenticate(user:password:)` or a mangled symbol such as `$s5MyApp...F`. */
  method: SwiftMethodName;

  /**
   * Parameters of the method, in order, without the implicit `self`. Without them, the parameter types are read from
   * the method's symbol. Declared parameters name the values and set their decoders; there must be one per argument of
   * the method.
   */
  params?: InputParam<SwiftValueType>[];

  /** Decoder settings for the return value. The return type is read from the method's symbol; no type is declared. */
  returns?: InputReturnSettings;

  /** Hook settings for this method. Override the collection's settings. */
  hookSettings?: InputHookSettings;

  /** Decoder settings for this method. Override the collection's settings. */
  decoderSettings?: InputDecoderSettings;
}

/**
 * A Swift method hook: a method, a `[method, decoderSettings]` tuple, or a detailed declaration.
 *
 * @public
 */
export type InputSwiftHook = SwiftMethodName | [SwiftMethodName, InputDecoderSettings] | InputSwiftHookDetails;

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
  decoderSettings?: InputDecoderSettings;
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

export function isSwiftHookCollection(hookScopeInput: object): hookScopeInput is InputSwiftHookCollection {
  return "swiftClass" in hookScopeInput || "swiftStruct" in hookScopeInput || "swiftEnum" in hookScopeInput;
}

// The kind and name of the type a collection hooks, e.g. `{ kind: "class", name: "MyApp.LoginViewModel" }`
export function swiftTypeOf(hookCollection: InputSwiftHookCollection): { kind: SwiftTypeKind; name: string } {
  if ("swiftClass" in hookCollection) return { kind: "class", name: hookCollection.swiftClass };
  if ("swiftStruct" in hookCollection) return { kind: "struct", name: hookCollection.swiftStruct };
  return { kind: "enum", name: hookCollection.swiftEnum };
}

// e.g. `MyApp.LoginViewModel.authenticate(user:password:)`
export function describeSwiftTarget(swiftType: string, method: string): string {
  return `${swiftType}.${method}`;
}

// A mangled symbol without the Mach-O `_` prefix, so `_$s...` and `$s...` give the same fingerprint
function normalizeSwiftMethod(method: string): string {
  const trimmed = method.trim();
  return trimmed.startsWith("_$") ? trimmed.slice(1) : trimmed;
}

// Normalizes one hook with the merged collection settings.
export function normalizeSwiftHook(
  swiftType: { kind: SwiftTypeKind; name: string },
  inputHook: InputSwiftHook,
  hookSettings: HookSettings,
  decoderSettings: BaseDecoderSettings,
): SwiftHookDeclaration {
  const owner = { swiftType: swiftType.name, swiftKind: swiftType.kind };
  if (typeof inputHook === "string") {
    return { ...owner, method: normalizeSwiftMethod(inputHook), hookSettings, decoderSettings };
  }

  if (Array.isArray(inputHook)) {
    const [method, methodDecoderSettings] = inputHook;
    return { ...owner, method: normalizeSwiftMethod(method), hookSettings, decoderSettings: { ...decoderSettings, ...methodDecoderSettings } };
  }

  const mergedHookSettings = inputHook.hookSettings ? { ...hookSettings, ...inputHook.hookSettings } : hookSettings;
  const mergedDecoderSettings = inputHook.decoderSettings ? { ...decoderSettings, ...inputHook.decoderSettings } : decoderSettings;
  return {
    ...owner,
    method: normalizeSwiftMethod(inputHook.method),
    ...(inputHook.params && { params: normalizeInputParams(inputHook.params, mergedDecoderSettings) }),
    ...(inputHook.returns && { returns: normalizeInputReturnSettings(inputHook.returns, mergedDecoderSettings) }),
    hookSettings: mergedHookSettings,
    decoderSettings: mergedDecoderSettings,
  };
}

// Merges the file's settings and the collection's.
export function mergeSwiftHookCollectionSettings(
  hookCollection: InputSwiftHookCollection,
  settings: FrookySettings,
): { hookSettings: HookSettings; decoderSettings: BaseDecoderSettings } {
  return {
    hookSettings: { ...settings.hookSettings, ...hookCollection.hookSettings },
    decoderSettings: { ...settings.decoderSettings, ...hookCollection.decoderSettings },
  };
}
