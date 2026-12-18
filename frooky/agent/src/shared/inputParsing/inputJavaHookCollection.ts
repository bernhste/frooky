import { BaseDecoderSettings, HookSettings, JavaDecoderName, JavaDecoderOptions } from "../frookySettings";
import { JavaHookDeclaration, JavaOverloadDeclaration } from "../hook/hookDeclaration";
import { InputParam, normalizeInputParams, normalizeInputReturnSettings } from "./inputDecodableTypes";
import { JavaValueType, toFridaTypeName, toJavaCallerPattern } from "./inputJavaNames";
import { InputDecoderSettings, InputDefaultDecoderSettings, InputHookSettings, InputReturnSettings, normalizeHookShorthand } from "./inputSettings";

/**
 * A specific overload of a Java method.
 *
 * @public
 */
export interface InputOverload {
  /**
   * Parameters of the overload, in order. Their types select the overload.
   */
  params: InputParam<JavaValueType, JavaDecoderName, JavaDecoderOptions>[];

  /**
   * Decoder settings for the return value. The return type is resolved via reflection; no type is declared.
   */
  returns?: InputReturnSettings<JavaDecoderName, JavaDecoderOptions>;
}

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

  /** Overloads to hook. If omitted, all overloads are hooked. */
  overloads?: InputOverload[];

  /** Hook settings for this method. Override the collection's settings. */
  hookSettings?: InputHookSettings;

  /** Decoder settings for this method. Override the collection's settings. */
  decoderSettings?: InputDecoderSettings<JavaDecoderName>;
}

/**
 * A Java method hook: a method name, a `[method, decoderSettings]` tuple, or a detailed declaration. A `*` or `**` in
 * the method name matches any characters.
 *
 * @public
 */
export type InputJavaHook = JavaMethodName | [JavaMethodName, InputDecoderSettings<JavaDecoderName>] | InputJavaHookDetails;

/**
 * Collection of hooks on methods of one Java class.
 *
 * @public
 */
export interface InputJavaHookCollection {
  /**
   * Fully qualified name of the class to hook, e.g. `android.content.Intent`. A `*` matches within a single package
   * segment, while `**` matches across package segments (e.g. `android.**` hooks all matching classes in `android`
   * and its subpackages). A nested class is written with `.` or `$`, e.g. `android.content.ClipData.Item`, in a pattern
   * only with `$`. Not written as a JVM descriptor such as `Landroid/content/Intent;`.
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

  /** Hook settings for all hooks in this collection. */
  hookSettings?: InputHookSettings;

  /** Decoder settings for all hooks in this collection. */
  decoderSettings?: InputDefaultDecoderSettings;
}

export function isJavaHookCollection(hookCollection: object): hookCollection is InputJavaHookCollection {
  return "javaClass" in hookCollection;
}

function normalizeOverload(overload: InputOverload, decoderSettings: BaseDecoderSettings): JavaOverloadDeclaration {
  return {
    params: normalizeInputParams(overload.params, decoderSettings).map((param) => ({
      ...param,
      type: toFridaTypeName(param.type),
      declaredType: param.type,
    })),
    ...(overload.returns && { returns: normalizeInputReturnSettings(overload.returns, decoderSettings) }),
  };
}

export function normalizeJavaHook(
  javaClass: string,
  inputHook: InputJavaHook,
  hookSettings: HookSettings,
  decoderSettings: BaseDecoderSettings,
  classLoader?: string,
): JavaHookDeclaration {
  const inherited = classLoader === undefined ? { javaClass } : { javaClass, classLoader };
  const hook: JavaHookDeclaration = normalizeHookShorthand(
    inputHook,
    hookSettings,
    decoderSettings,
    (method, hookSettings, decoderSettings) => ({ ...inherited, method, hookSettings, decoderSettings }),
    (details, hookSettings, decoderSettings) => ({
      ...inherited,
      method: details.method,
      ...(details.overloads && { overloads: details.overloads.map((overload) => normalizeOverload(overload, decoderSettings)) }),
      hookSettings,
      decoderSettings,
    }),
  );
  const { callerFilter } = hook.hookSettings;
  if (callerFilter.length === 0) return hook;
  return { ...hook, hookSettings: { ...hook.hookSettings, callerFilter: callerFilter.map(toJavaCallerPattern) } };
}
