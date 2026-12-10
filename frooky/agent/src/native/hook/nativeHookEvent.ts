import { DecodedValue } from "../../shared/decoders/decodedValue";
import { HookEvent } from "../../shared/event/hookEvent";
import { DecodedArgs } from "../../shared/hook/hookManager";
import { HookStackTrace } from "../../shared/platformStackTrace";
import { NativeHook } from "./nativeHook";

export class NativeHookEvent extends HookEvent {
  module: string;
  symbol?: string;
  offset?: string;
  address: string;

  constructor(hook: NativeHook, hashCode: string, decodedArgs?: DecodedArgs, returnValue?: DecodedValue, stackTrace?: HookStackTrace) {
    super(decodedArgs, returnValue, stackTrace);
    this.type += "-native";
    this.module = hook.module.name;
    this.symbol = hook.symbolName;
    this.offset = hook.offset;
    this.address = hook.symbolAddress.toString();
    this.hashCode = hashCode;
  }

  protected targetFields(): Record<string, unknown> {
    return { module: this.module, symbol: this.symbol, offset: this.offset, address: this.address };
  }
}
