import type { DecodedArgs, DecodedReturnValue } from "../../shared/decoders/decodedValue";
import { HookEvent } from "../../shared/event/hookEvent";
import { describeNativeTarget } from "../../shared/inputParsing/inputNativeHookCollection";
import type { HookStackTrace } from "../../shared/platformStackTrace";
import type { NativeHook } from "./nativeHook";

export class NativeHookEvent extends HookEvent {
  declare protected readonly hook: NativeHook;

  constructor(
    hook: NativeHook,
    hashCode: string,
    decodedArgs?: DecodedArgs,
    returnValue?: DecodedReturnValue,
    stackTrace?: HookStackTrace,
    exception?: string,
  ) {
    super(decodedArgs, returnValue, stackTrace, exception, hashCode);
    this.hook = hook;
  }

  get kind() {
    return "native" as const;
  }

  get module(): string {
    return this.hook.module.name;
  }

  get symbol(): string | undefined {
    return this.hook.symbolName;
  }

  get offset(): string | undefined {
    return this.hook.offset;
  }

  get address(): string {
    return this.hook.address.toString();
  }

  protected targetFields(): Record<string, unknown> {
    return { module: this.module, symbol: this.symbol, offset: this.offset, address: this.address };
  }

  static targetOf(hook: NativeHook): Record<string, unknown> {
    return new NativeHookEvent(hook, "").targetFields();
  }

  describeTarget(): string {
    return describeNativeTarget(this.module, this);
  }
}
