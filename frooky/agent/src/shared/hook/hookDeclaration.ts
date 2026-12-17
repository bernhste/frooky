import { Direction, Param, RetType } from "../decoders/decodable";
import { DecoderSettings, HookSettings, BaseDecoderSettings } from "../frookySettings";

export interface JavaOverloadDeclaration {
  params: Param[];
  returns?: DecoderSettings;
}

export interface JavaHookDeclaration {
  javaClass: string;
  classLoader?: string;
  method: string;
  overloads?: JavaOverloadDeclaration[];
  hookSettings: HookSettings;
  decoderSettings: BaseDecoderSettings;
}

interface NativeHookDeclarationBase {
  module: string;
  params?: Param[];
  returns?: RetType;
  hookSettings: HookSettings;
  decoderSettings: BaseDecoderSettings;
}

export interface NativeSymbolHookDeclaration extends NativeHookDeclarationBase {
  symbol: string;
  offset?: never;
}

export interface NativeOffsetHookDeclaration extends NativeHookDeclarationBase {
  offset: string;
  symbol?: never;
}

export type NativeHookDeclaration = NativeSymbolHookDeclaration | NativeOffsetHookDeclaration;

export interface ObjcHookDeclaration {
  objcClass: string;
  includeSubclasses?: boolean;
  method: string;
  params?: Param[];
  returns?: DecoderSettings;
  hookSettings: HookSettings;
  decoderSettings: BaseDecoderSettings;
}

export type SwiftTypeKind = "class" | "struct" | "enum";

// Without `name` or `direction`, the hook takes them from the method's symbol.
export interface SwiftParamDeclaration {
  type: string;
  name?: string;
  direction?: Direction;
  settings: DecoderSettings;
}

export interface SwiftOverloadDeclaration {
  params: SwiftParamDeclaration[];
  returns?: DecoderSettings;
}

export interface SwiftHookDeclaration {
  swiftType: string;
  swiftKind: SwiftTypeKind;
  method: string;
  overloads?: SwiftOverloadDeclaration[];
  hookSettings: HookSettings;
  decoderSettings: BaseDecoderSettings;
}
