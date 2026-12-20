import { FrookyMetadata as InputFrookyMetadata } from "./frookyMetadata";
import { NativeTypeName, NativeValueType } from "./inputParsing/inputDecodableTypes";
import { InputJavaHookCollection } from "./inputParsing/inputJavaHookCollection";
import { InputNativeHookCollection } from "./inputParsing/inputNativeHookCollection";
import { InputObjcHookCollection } from "./inputParsing/inputObjcHookCollection";
import { InputSwiftHookCollection } from "./inputParsing/inputSwiftHookCollection";
import { InputSettings } from "./inputParsing/inputSettings";

export const SCHEMA_VERSION = 1;

/**
 * Root of a frooky hook file.
 *
 * @public
 */
export interface InputFrookyConfig {
  /**
   * Version of the hook-file format the file is written in. Default: `1`.
   */
  schemaVersion?: 1;

  /**
   * Descriptive information about the hook file.
   */
  metadata?: InputFrookyMetadata;

  /**
   * Default settings for all hooks in this file. Can be overridden per hook collection or hook.
   */
  settings?: InputSettings;

  /**
   * Native hooks: what type names that frooky doesn't know stand for, like a `typedef` in C, e.g.
   * `{ GLfloat: float, GLenum: unsigned int, MyHandle: void * }`. Events show the name, and the value is read as the
   * type it stands for, also in pointers such as `GLfloat *`.
   */
  types?: Record<NativeTypeName, NativeValueType>;

  /**
   * Hook collections to install: Java (Android), native (Android and iOS), Objective-C and Swift (iOS, preview).
   */
  hookCollections: (InputJavaHookCollection | InputNativeHookCollection | InputObjcHookCollection | InputSwiftHookCollection)[];
}
