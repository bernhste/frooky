import { DecodedValue } from "../../../shared/decoders/decodedValue";
import { HookEvent } from "../../../shared/event/hookEvent";
import { MethodType } from "../../../shared/hook/hook";
import { SwiftTypeKind } from "../../../shared/hook/hookDeclaration";
import { DecodedArgs } from "../../../shared/hook/hookManager";
import { describeSwiftTarget } from "../../../shared/inputParsing/inputSwiftHookCollection";
import { HookStackTrace } from "../../../shared/platformStackTrace";
import { formatSwiftMethodSelector, SwiftHook } from "./swiftHook";

export class SwiftHookEvent extends HookEvent {
  declare protected readonly hook: SwiftHook;
  declare readonly swiftType: string;

  constructor(
    hook: SwiftHook,
    swiftType: string,
    hashCode: string | undefined,
    decodedArgs?: DecodedArgs,
    returnValue?: DecodedValue,
    stackTrace?: HookStackTrace,
    exception?: string,
  ) {
    super(decodedArgs, returnValue, stackTrace, exception, hashCode);
    this.hook = hook;
    this.swiftType = swiftType;
  }

  get type() {
    return "hook-swift";
  }

  get swiftKind(): SwiftTypeKind {
    return this.hook.swiftKind;
  }

  get method(): string {
    return formatSwiftMethodSelector(this.hook.methodName, this.hook.argLabels);
  }

  get methodType(): MethodType {
    return this.hook.methodType;
  }

  get symbol(): string | undefined {
    return this.hook.mangledSymbol;
  }

  protected targetVariant(): string {
    return this.swiftType;
  }

  protected targetFields(): Record<string, unknown> {
    return {
      swiftType: this.swiftType,
      swiftKind: this.swiftKind,
      method: this.method,
      methodType: this.methodType,
      ...(this.symbol && { symbol: this.symbol }),
    };
  }

  describeTarget(): string {
    return describeSwiftTarget(this.swiftType, this.method);
  }
}
