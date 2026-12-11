import { BaseDecoderSettings, FrookySettings, HookSettings } from "../frookySettings";
import { NativeHookDeclaration } from "../hook/hookDeclaration";
import { InputParam, InputReturn, NativeValueType, normalizeInputParams, normalizeInputReturn } from "./inputDecodableTypes";
import { isJavaHookCollection } from "./inputJavaHookCollection";
import { isObjcHookCollection } from "./inputObjcHookCollection";
import { InputDecoderSettings, InputHookSettings } from "./inputSettings";
import { isSwiftHookCollection } from "./inputSwiftHookCollection";

/**
 * Fields shared by every detailed native hook declaration.
 *
 * @public
 */
export interface InputNativeHookBase {
  /** Parameters of the function, in order. */
  params?: InputParam<NativeValueType>[];

  /** Return type of the function. Without it, the return value isn't decoded. */
  returns?: InputReturn;

  /** Hook settings for this function. Override the collection's settings. */
  hookSettings?: InputHookSettings;

  /** Decoder settings for this function. Override the collection's settings. */
  decoderSettings?: InputDecoderSettings;
}

/**
 * The exported symbol name of a function, e.g. `open` or `_ZN7android6Parcel13writeString16EPKDsm`, without
 * whitespace. A `*` or `**` matches any characters.
 *
 * @pattern ^[^\s\x00-\x1f\x7f-\x9f]+$
 * @public
 */
export type NativeSymbolName = string;

/**
 * An offset as a hex string: `0x` and hex digits, e.g. `"0x1a2b4"` or `"0x000000000001A2B4"`.
 *
 * @pattern ^0x[0-9a-fA-F]+$
 * @public
 */
export type ModuleOffsetText = string;

/**
 * An offset as a YAML number, e.g. `0x1a2b4`: a whole number, not negative.
 *
 * @minimum 0
 * @asType integer
 * @public
 */
export type ModuleOffsetNumber = number;

/**
 * A native function hook located by its exported symbol name.
 *
 * @public
 */
export interface InputNativeSymbolHook extends InputNativeHookBase {
  /**
   * Exported symbol name of the function. A `*` or `**` matches any characters, e.g. `SSL_*` hooks every exported
   * function of the module whose name starts with `SSL_`.
   */
  symbol: NativeSymbolName;

  /** Not allowed together with `symbol`. */
  offset?: never;
}

/**
 * A native function hook located by its offset from the module's base address, for functions without an exported symbol.
 *
 * @public
 */
export interface InputNativeOffsetHook extends InputNativeHookBase {
  /**
   * Offset of the function from the module's base address, e.g. `0x1a2b4`: the address shown by a disassembler
   * minus the image base it loaded the module at. A YAML number, or a string starting with `0x`.
   */
  offset: ModuleOffsetText | ModuleOffsetNumber;

  /** Not allowed together with `offset`. */
  symbol?: never;
}

/**
 * Detailed declaration of a native function hook, located either by `symbol` or by `offset`.
 *
 * @public
 */
export type InputNativeHookDetails = InputNativeSymbolHook | InputNativeOffsetHook;

/**
 * A native function hook: a symbol name, a `[symbol, decoderSettings]` tuple, or a detailed declaration. A `*` or `**`
 * in the symbol name matches any characters.
 *
 * @public
 */
export type InputNativeHook = NativeSymbolName | [NativeSymbolName, InputDecoderSettings] | InputNativeHookDetails;

/**
 * Collection of hooks on functions of one native module.
 *
 * @public
 */
export interface InputNativeHookCollection {
  /**
   * File name of the module that exports the functions, e.g. `libssl.so`, without its path. A `*` or `**` matches any
   * characters, e.g. `libssl*.so` hooks the functions in every module whose name matches, also in modules that load
   * later.
   *
   * @pattern ^[^/\s\x00-\x1f\x7f-\x9f]+$
   */
  module: string;

  /** Functions to hook. */
  hooks: InputNativeHook[];

  /** Hook settings for all hooks in this collection. */
  hookSettings?: InputHookSettings;

  /** Decoder settings for all hooks in this collection. */
  decoderSettings?: InputDecoderSettings;
}

const NON_NATIVE_COLLECTION_PREDICATES: readonly ((collection: object) => boolean)[] = [
  isJavaHookCollection,
  isObjcHookCollection,
  isSwiftHookCollection,
];

export function isNativeHookCollection(hookCollection: object): hookCollection is InputNativeHookCollection {
  return "module" in hookCollection && !NON_NATIVE_COLLECTION_PREDICATES.some((isOther) => isOther(hookCollection));
}

export function normalizeNativeHook(
  inputHook: InputNativeHook,
  module: string,
  hookSettings: HookSettings,
  decoderSettings: BaseDecoderSettings,
): NativeHookDeclaration {
  if (typeof inputHook === "string") {
    return { symbol: inputHook, module, hookSettings, decoderSettings };
  }

  if (Array.isArray(inputHook)) {
    const [symbol, hookDecoderSettings] = inputHook;
    return { symbol, module, hookSettings, decoderSettings: { ...decoderSettings, ...hookDecoderSettings } };
  }

  const mergedHookSettings = inputHook.hookSettings ? { ...hookSettings, ...inputHook.hookSettings } : hookSettings;
  const mergedDecoderSettings = inputHook.decoderSettings ? { ...decoderSettings, ...inputHook.decoderSettings } : decoderSettings;

  const target = inputHook.symbol !== undefined ? { symbol: inputHook.symbol } : { offset: normalizeModuleOffset(inputHook.offset) };
  const params = inputHook.params && normalizeInputParams(inputHook.params, mergedDecoderSettings);
  const returns = inputHook.returns && normalizeInputReturn(inputHook.returns, mergedDecoderSettings);

  return {
    ...target,
    module,
    ...(params && { params }),
    ...(returns && { returns }),
    hookSettings: mergedHookSettings,
    decoderSettings: mergedDecoderSettings,
  };
}

// YAML parses unquoted 0x1a2b4 as a number; strings require 0x to avoid decimal/hex ambiguity.
export function normalizeModuleOffset(offset: string | number): string {
  if (typeof offset === "number") {
    return `0x${offset.toString(16)}`;
  }
  const match = /^0x([0-9a-fA-F]+)$/.exec(offset);
  if (!match) {
    throw new Error(`Invalid offset "${offset}": must be a hex number starting with 0x, e.g. 0x1a2b4.`);
  }
  // Drop leading zeros that disassemblers (e.g. IDA) often print.
  return `0x${match[1].replace(/^0+(?=.)/, "").toLowerCase()}`;
}

export function describeNativeTarget(module: string, target: { symbol?: string; offset?: string | number }): string {
  if (target.symbol !== undefined) return `${module}!${target.symbol}`;
  const offset = typeof target.offset === "number" ? `0x${target.offset.toString(16)}` : target.offset;
  return `${module}+${offset}`;
}

export function mergeNativeHookCollectionSettings(
  hookCollection: InputNativeHookCollection,
  settings: FrookySettings,
): { hookSettings: HookSettings; decoderSettings: BaseDecoderSettings } {
  return {
    hookSettings: { ...settings.hookSettings, ...hookCollection.hookSettings },
    decoderSettings: { ...settings.decoderSettings, ...hookCollection.decoderSettings },
  };
}

export function normalizeNativeHookCollection(
  hookCollection: InputNativeHookCollection,
  settings: FrookySettings,
): Omit<InputNativeHookCollection, "hooks"> & {
  hooks: NativeHookDeclaration[];
  hookSettings: HookSettings;
  decoderSettings: BaseDecoderSettings;
} {
  const { hookSettings, decoderSettings } = mergeNativeHookCollectionSettings(hookCollection, settings);
  return {
    ...hookCollection,
    hooks: hookCollection.hooks.map((inputHook) => normalizeNativeHook(inputHook, hookCollection.module, hookSettings, decoderSettings)),
    hookSettings,
    decoderSettings,
  };
}
