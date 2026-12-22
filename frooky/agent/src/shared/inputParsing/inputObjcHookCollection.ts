import type { FrookySettings, ObjcValueDecoderName, WithoutBareConstants } from "../frookySettings";
import type { ObjcHookDeclaration } from "../hook/hookDeclaration";
import type { InputParam, ObjcValueType } from "./inputDecodableTypes";
import { normalizeInputParams, normalizeInputMethodReturn } from "./inputDecodableTypes";
import type { EnumConstants, InputMethodReturn, InputSettings } from "./inputSettings";
import { mergeSettings, toHookDetails } from "./inputSettings";

/**
 * An Objective-C method: `-` for an instance method or `+` for a class method, then its selector, e.g.
 * `-setObject:forKey:` or `+URLWithString:`. Without `-` or `+`, both the instance and the class method with the
 * selector are hooked. A `*` matches any characters of the selector, e.g. `-init*`. Quote it in YAML, as a selector
 * that ends with `:` is YAML syntax.
 *
 * @pattern ^\s*(?:[-+]\s*)?[A-Za-z_*][A-Za-z0-9_:*]*$
 * @public
 */
export type ObjcMethodName = string;

/**
 * Detailed declaration of an Objective-C method hook.
 *
 * @public
 */
export interface InputObjcHookDetails {
  /** The method, e.g. `-setObject:forKey:` or `+URLWithString:`. */
  method: ObjcMethodName;

  /**
   * Parameters of the method, in order, without the implicit `self` and `_cmd`. Without them, the parameter types are
   * read from the method's type encoding. Declared parameters name the values and set their decoders; there must be
   * one per argument of the method.
   */
  params?: InputParam<ObjcValueType, ObjcValueDecoderName, EnumConstants>[];

  /**
   * How the return value is decoded. The return type is read from the method's type encoding; no type is
   * declared.
   */
  returns?: InputMethodReturn<WithoutBareConstants<ObjcValueDecoderName>, EnumConstants>;

  /** Settings for this method. Override the collection's settings. */
  settings?: InputSettings;
}

/**
 * An Objective-C method hook: a method, a `[method, settings]` tuple, or a detailed declaration.
 *
 * @public
 */
export type InputObjcHook = ObjcMethodName | [ObjcMethodName, InputSettings] | InputObjcHookDetails;

/**
 * Collection of hooks on methods of one Objective-C class.
 *
 * @public
 */
export interface InputObjcHookCollection {
  /**
   * Name of the class to hook, e.g. `NSUserDefaults`. Only the methods the class implements itself are hooked, not the
   * ones it inherits. A `*` matches any characters, e.g. `NSURL*` hooks every loaded class whose name starts with
   * `NSURL`, also classes that load later.
   *
   * @pattern ^[A-Za-z_*][A-Za-z0-9_.*]*$
   */
  objcClass: string;

  /**
   * Also hook the subclasses of the class that implement a method themselves, also subclasses that load later. A
   * subclass that inherits the method runs the class's own implementation, which is hooked anyway. Meant for class
   * clusters such as `NSData`, `NSString` or `NSURLSession`, whose objects are private subclasses (e.g. `__NSCFData`);
   * a class with many subclasses, e.g. `NSObject`, gets as many hooks. Default: `false`.
   */
  includeSubclasses?: boolean;

  /** Methods to hook. */
  hooks: InputObjcHook[];

  /** Settings for all hooks in this collection. */
  settings?: InputSettings;
}

export function isObjcHookCollection(hookCollection: object): hookCollection is InputObjcHookCollection {
  return "objcClass" in hookCollection;
}

export function parseObjcMethodName(method: string): { kind?: "-" | "+"; selector: string } {
  const [, kind, selector] = /^\s*([-+])?\s*(.*?)\s*$/.exec(method)!;
  return kind ? { kind: kind as "-" | "+", selector } : { selector };
}

export function describeObjcTarget(objcClass: string, method: string): string {
  const { kind, selector } = parseObjcMethodName(method);
  return `${kind ?? "±"}[${objcClass} ${selector}]`;
}

export function normalizeObjcHook(
  objcClass: string,
  inputHook: InputObjcHook,
  inheritedSettings: FrookySettings,
  includeSubclasses = false,
): ObjcHookDeclaration {
  const { method, params, returns, settings } = toHookDetails<InputObjcHookDetails>(inputHook, (method) => ({ method }));
  const { hookSettings, decoderSettings } = mergeSettings(inheritedSettings, settings);
  const { kind, selector } = parseObjcMethodName(method);
  return {
    objcClass,
    // Omit when false so declarations without includeSubclasses keep the same fingerprint.
    ...(includeSubclasses && { includeSubclasses: true }),
    // Without whitespace, so spacing differences produce the same fingerprint.
    method: `${kind ?? ""}${selector}`,
    ...(params && { params: normalizeInputParams(params, decoderSettings) }),
    ...(returns && { returns: normalizeInputMethodReturn(returns, decoderSettings) }),
    hookSettings,
    decoderSettings,
  };
}
