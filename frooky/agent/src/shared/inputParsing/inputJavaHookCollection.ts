import type { FrookySettings, JavaDecoderName } from "../frookySettings";
import type { JavaHookDeclaration } from "../hook/hookDeclaration";
import type { InputParam } from "./inputDecodableTypes";
import { normalizeInputParams, normalizeInputMethodReturn } from "./inputDecodableTypes";
import type { JavaValueType } from "./inputJavaNames";
import { toFridaTypeName, toJavaCallerFilter } from "./inputJavaNames";
import type { InputMethodReturn, InputSettings, JavaConstants } from "./inputSettings";
import { mergeSettings, toHookDetails } from "./inputSettings";

/**
 * The name of a Java method, e.g. `doFinal`, or `$init` for constructors: only the name, without parameter types. A
 * `*` or `**` matches any characters.
 *
 * @pattern ^[^\s./;\[\]<>():,\x00-\x1f\x7f-\x9f]+$
 * @public
 */
export type JavaMethodName = string;

/**
 * Detailed declaration of a Java method hook.
 *
 * @public
 */
export interface InputJavaHookDetails {
  /**
   * Method name. Use `$init` for constructors. A `*` or `**` matches any characters, e.g. `get*` hooks every method of
   * the class whose name starts with `get`, but no inherited method and no constructor.
   */
  method: JavaMethodName;

  /**
   * Parameters of the overload to hook, in order. Their types select the overload. Without `params`, all overloads are
   * hooked.
   */
  params?: InputParam<JavaValueType, JavaDecoderName, JavaConstants>[];

  /**
   * How the return value is decoded. The return type is resolved via reflection; no type is declared.
   */
  returns?: InputMethodReturn<JavaDecoderName, JavaConstants>;

  /** Settings for this method. Override the collection's settings. */
  settings?: InputSettings;
}

/**
 * A Java method hook: a method name, a `[method, settings]` tuple, or a detailed declaration. A `*` or `**` in
 * the method name matches any characters.
 *
 * @public
 */
export type InputJavaHook = JavaMethodName | [JavaMethodName, InputSettings] | InputJavaHookDetails;

/**
 * Collection of hooks on methods of one Java class.
 *
 * @public
 */
export interface InputJavaHookCollection {
  /**
   * Fully qualified name of the class to hook, e.g. `android.content.Intent`. A `*` matches within a single package
   * segment, while `**` matches across package segments (e.g. `android.**` hooks all matching classes in `android`
   * and its subpackages). A nested class is written with `.` or `$`, e.g. `android.content.ClipData.Item`. Not written as a JVM descriptor such as `Landroid/content/Intent;`.
   *
   * @pattern ^[^\s./;\[\]<>():,\x00-\x1f\x7f-\x9f]+(\.[^\s./;\[\]<>():,\x00-\x1f\x7f-\x9f]+)*$
   */
  javaClass: string;

  /**
   * Fully qualified name of a custom `ClassLoader` subclass, e.g. `com.example.PluginLoader`. The class is then only
   * hooked as loaded by instances of this class loader, also when one of them loads it later. Only needed for a class
   * loader that doesn't extend `BaseDexClassLoader` (e.g. one that defines classes with `DexFile.loadClass()`), or to
   * hook a class that also exists in another class loader.
   *
   * @pattern ^[^\s./;\[\]<>():,\x00-\x1f\x7f-\x9f]+(\.[^\s./;\[\]<>():,\x00-\x1f\x7f-\x9f]+)*$
   */
  classLoader?: string;

  /** Methods to hook. */
  hooks: InputJavaHook[];

  /** Settings for all hooks in this collection. */
  settings?: InputSettings;
}

export function isJavaHookCollection(hookCollection: object): hookCollection is InputJavaHookCollection {
  return "javaClass" in hookCollection;
}

export function normalizeJavaHook(
  javaClass: string,
  inputHook: InputJavaHook,
  inheritedSettings: FrookySettings,
  classLoader?: string,
): JavaHookDeclaration {
  const { method, params, returns, settings } = toHookDetails<InputJavaHookDetails>(inputHook, (method) => ({ method }));
  const { hookSettings, decoderSettings } = mergeSettings(inheritedSettings, settings);
  const { callerFilter } = hookSettings;
  return {
    javaClass,
    ...(classLoader !== undefined && { classLoader }),
    method,
    ...(params && {
      params: normalizeInputParams(params, decoderSettings).map((param) => ({ ...param, type: toFridaTypeName(param.type) })),
    }),
    ...(returns && { returns: normalizeInputMethodReturn(returns, decoderSettings) }),
    hookSettings: callerFilter === null ? hookSettings : { ...hookSettings, callerFilter: toJavaCallerFilter(callerFilter) },
    decoderSettings,
  };
}
