import type { DecodedArgs, DecodedValue } from "../../../shared/decoders/decodedValue";
import { HookEvent } from "../../../shared/event/hookEvent";
import type { MethodType } from "../../../shared/hook/hook";
import type { SwiftTypeKind } from "../../../shared/hook/hookDeclaration";
import { describeSwiftTarget } from "../../../shared/inputParsing/inputSwiftHookCollection";
import type { HookStackTrace } from "../../../shared/platformStackTrace";
import type { SwiftHook } from "./swiftHook";
import { formatSwiftMethodSelector } from "./swiftHook";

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

  get kind() {
    return "swift" as const;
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

  protected override targetVariant(): string {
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

  static targetOf(hook: SwiftHook): Record<string, unknown> {
    return new SwiftHookEvent(hook, hook.swiftType, undefined).targetFields();
  }

  describeTarget(): string {
    return describeSwiftTarget(this.swiftType, this.method);
  }
}
