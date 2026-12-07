import { BaseDecoderSettings, FrookySettings, HookSettings } from "../frookySettings";
import { ObjcHookDeclaration } from "../hook/hookDeclaration";
import { InputParam, normalizeInputParams, normalizeInputReturnSettings, ObjcValueType } from "./inputDecodableTypes";
import { InputDecoderSettings, InputHookSettings, InputReturnSettings } from "./inputSettings";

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
  params?: InputParam<ObjcValueType>[];

  /**
   * Decoder settings for the return value. The return type is read from the method's type encoding; no type is
   * declared.
   */
  returns?: InputReturnSettings;

  /** Hook settings for this method. Override the collection's settings. */
  hookSettings?: InputHookSettings;

  /** Decoder settings for this method. Override the collection's settings. */
  decoderSettings?: InputDecoderSettings;
}

/**
 * An Objective-C method hook: a method, a `[method, decoderSettings]` tuple, or a detailed declaration.
 *
 * @public
 */
export type InputObjcHook = ObjcMethodName | [ObjcMethodName, InputDecoderSettings] | InputObjcHookDetails;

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

  /** Hook settings for all hooks in this collection. */
  hookSettings?: InputHookSettings;

  /** Decoder settings for all hooks in this collection. */
  decoderSettings?: InputDecoderSettings;
}

export function isObjcHookCollection(hookScopeInput: object): hookScopeInput is InputObjcHookCollection {
  return "objcClass" in hookScopeInput;
}

// e.g. `- setObject:forKey:` -> `{ kind: "-", selector: "setObject:forKey:" }`, `init` -> `{ selector: "init" }`
export function parseObjcMethodName(method: string): { kind?: "-" | "+"; selector: string } {
  const [, kind, selector] = /^\s*([-+])?\s*(.*?)\s*$/.exec(method)!;
  return kind ? { kind: kind as "-" | "+", selector } : { selector };
}

// e.g. `-[NSUserDefaults setObject:forKey:]`, or `±[NSURL URLWithString:]` for a method without `-` or `+`
export function describeObjcTarget(objcClass: string, method: string): string {
  const { kind, selector } = parseObjcMethodName(method);
  return `${kind ?? "±"}[${objcClass} ${selector}]`;
}

// Normalizes one hook with the merged collection settings. The method is written as `-sel:` or `+sel:`, without
// whitespace, so the same method gives the same fingerprint however it is spaced.
export function normalizeObjcHook(
  objcClass: string,
  inputHook: InputObjcHook,
  hookSettings: HookSettings,
  decoderSettings: BaseDecoderSettings,
  includeSubclasses = false,
): ObjcHookDeclaration {
  const normalizeMethod = (method: string) => {
    const { kind, selector } = parseObjcMethodName(method);
    return `${kind ?? ""}${selector}`;
  };
  // only when set, so declarations without it keep their fingerprint
  const target = { objcClass, ...(includeSubclasses && { includeSubclasses: true }) };
  if (typeof inputHook === "string") {
    return { ...target, method: normalizeMethod(inputHook), hookSettings, decoderSettings };
  }

  if (Array.isArray(inputHook)) {
    const [method, methodDecoderSettings] = inputHook;
    return { ...target, method: normalizeMethod(method), hookSettings, decoderSettings: { ...decoderSettings, ...methodDecoderSettings } };
  }

  const mergedHookSettings = inputHook.hookSettings ? { ...hookSettings, ...inputHook.hookSettings } : hookSettings;
  const mergedDecoderSettings = inputHook.decoderSettings ? { ...decoderSettings, ...inputHook.decoderSettings } : decoderSettings;
  return {
    ...target,
    method: normalizeMethod(inputHook.method),
    ...(inputHook.params && { params: normalizeInputParams(inputHook.params, mergedDecoderSettings) }),
    ...(inputHook.returns && { returns: normalizeInputReturnSettings(inputHook.returns, mergedDecoderSettings) }),
    hookSettings: mergedHookSettings,
    decoderSettings: mergedDecoderSettings,
  };
}

// Merges the file's settings and the collection's.
export function mergeObjcHookCollectionSettings(
  hookCollection: InputObjcHookCollection,
  settings: FrookySettings,
): { hookSettings: HookSettings; decoderSettings: BaseDecoderSettings } {
  return {
    hookSettings: { ...settings.hookSettings, ...hookCollection.hookSettings },
    decoderSettings: { ...settings.decoderSettings, ...hookCollection.decoderSettings },
  };
}
