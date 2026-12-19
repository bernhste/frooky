import { DecodedReturnValue } from "../../shared/decoders/decodedValue";
import { HookEvent } from "../../shared/event/hookEvent";
import { DecodedArgs } from "../../shared/hook/hookManager";
import { describeNativeTarget } from "../../shared/inputParsing/inputNativeHookCollection";
import { HookStackTrace } from "../../shared/platformStackTrace";
import { NativeHook } from "./nativeHook";

export class NativeHookEvent extends HookEvent {
  readonly type = "hook-native";
  module: string;
  symbol?: string;
  offset?: string;
  address: string;

  constructor(
    hook: NativeHook,
    hashCode: string,
    decodedArgs?: DecodedArgs,
    returnValue?: DecodedReturnValue,
    stackTrace?: HookStackTrace,
    exception?: string,
  ) {
    super(decodedArgs, returnValue, stackTrace, exception);
    this.module = hook.module.name;
    this.symbol = hook.symbolName;
    this.offset = hook.offset;
    this.address = hook.address.toString();
    this.hashCode = hashCode;
  }

  protected targetFields(): Record<string, unknown> {
    return { module: this.module, symbol: this.symbol, offset: this.offset, address: this.address };
  }

  describeTarget(): string {
    return describeNativeTarget(this.module, this);
  }
}
