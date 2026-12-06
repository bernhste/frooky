import { Param, RetType } from "../decoders/decodable";
import { DecoderSettings, HookSettings, BaseDecoderSettings } from "../frookySettings";

// Hook declarations as the agent processes them, produced from the `Input*` hook-file types by the `normalize*`
// functions: shorthands are expanded, the class or module is inherited from the collection, and every settings
// object is complete, merged from the defaults, the file, the collection, the hook and the value itself.

// A declared overload of a Java method. Without `returns`, the return value is decoded with the hook's decoderSettings.
export interface JavaOverloadDeclaration {
  params: Param[];
  returns?: DecoderSettings;
}

export interface JavaHookDeclaration {
  javaClass: string;
  classLoader?: string;
  // `$init` for constructors
  method: string;
  // without overloads, every overload of the method is hooked
  overloads?: JavaOverloadDeclaration[];
  hookSettings: HookSettings;
  decoderSettings: BaseDecoderSettings;
}

interface NativeHookDeclarationBase {
  module: string;
  // without params, no arguments are decoded
  params?: Param[];
  // without returns, the return value isn't decoded
  returns?: RetType;
  hookSettings: HookSettings;
  decoderSettings: BaseDecoderSettings;
}

export interface NativeSymbolHookDeclaration extends NativeHookDeclarationBase {
  symbol: string;
  offset?: never;
}

export interface NativeOffsetHookDeclaration extends NativeHookDeclarationBase {
  // lowercase hex, e.g. `0x1a2b4`
  offset: string;
  symbol?: never;
}

export type NativeHookDeclaration = NativeSymbolHookDeclaration | NativeOffsetHookDeclaration;

// A declared Objective-C method. Without params, the parameter types come from the method's type encoding.
export interface ObjcHookDeclaration {
  objcClass: string;
  // also the subclasses that implement the method themselves; left out when false
  includeSubclasses?: boolean;
  // `-sel:` for an instance method, `+sel:` for a class method, or `sel:` for both
  method: string;
  params?: Param[];
  // the decoder settings of the return value, whose type comes from the type encoding
  returns?: DecoderSettings;
  hookSettings: HookSettings;
  decoderSettings: BaseDecoderSettings;
}

export type SwiftTypeKind = "class" | "struct" | "enum";

// A declared Swift method. Without params, the parameter types come from the method's demangled symbol.
export interface SwiftHookDeclaration {
  // e.g. `MyApp.LoginViewModel` or `LoginViewModel`
  swiftType: string;
  swiftKind: SwiftTypeKind;
  // e.g. `authenticate` or `authenticate(user:password:)`
  method: string;
  params?: Param[];
  // the decoder settings of the return value, whose type comes from the symbol
  returns?: DecoderSettings;
  hookSettings: HookSettings;
  decoderSettings: BaseDecoderSettings;
}
