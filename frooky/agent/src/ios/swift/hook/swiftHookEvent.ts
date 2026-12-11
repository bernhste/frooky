import { DecodedValue } from "../../../shared/decoders/decodedValue";
import { HookEvent } from "../../../shared/event/hookEvent";
import { SwiftTypeKind } from "../../../shared/hook/hookDeclaration";
import { DecodedArgs } from "../../../shared/hook/hookManager";
import { describeSwiftTarget } from "../../../shared/inputParsing/inputSwiftHookCollection";
import { HookStackTrace } from "../../../shared/platformStackTrace";
import { SwiftHook } from "./swiftHook";

export class SwiftHookEvent extends HookEvent {
  readonly type = "hook-swift";
  readonly swiftType: string;
  readonly swiftKind: SwiftTypeKind;
  readonly method: string;
  readonly symbol: string;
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

  describeTarget(): string {
    return describeSwiftTarget(this.swiftType, this.method);
  }
}
