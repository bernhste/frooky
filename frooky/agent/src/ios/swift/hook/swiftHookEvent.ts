import { DecodedValue } from "../../../shared/decoders/decodedValue";
import { HookEvent } from "../../../shared/event/hookEvent";
import { SwiftTypeKind } from "../../../shared/hook/hookDeclaration";
import { DecodedArgs } from "../../../shared/hook/hookManager";
import { HookStackTrace } from "../../../shared/platformStackTrace";
import { SwiftHook } from "./swiftHook";

export class SwiftHookEvent extends HookEvent {
  readonly swiftType: string;
  readonly swiftKind: SwiftTypeKind;
  readonly method: string;
  // the demangled symbol of the hooked overload
  readonly symbol: string;
  // its mangled symbol, e.g. to declare the hook by it, if known
  readonly mangledSymbol?: string;

  constructor(
    hook: SwiftHook,
    hashCode: string | undefined,
    decodedArgs?: DecodedArgs,
    returnValue?: DecodedValue,
    stackTrace?: HookStackTrace,
    exception?: string,
  ) {
    super(decodedArgs, returnValue, stackTrace);
    this.type += "-swift";
    this.swiftType = hook.swiftType;
    this.swiftKind = hook.swiftKind;
    this.method = hook.methodName;
    this.symbol = hook.methodSymbol;
    this.mangledSymbol = hook.mangledSymbol;
    this.hashCode = hashCode;
    this.exception = exception;
  }

  protected targetFields(): Record<string, unknown> {
    return {
      swiftType: this.swiftType,
      swiftKind: this.swiftKind,
      method: this.method,
      symbol: this.symbol,
      ...(this.mangledSymbol && { mangledSymbol: this.mangledSymbol }),
    };
  }
}
