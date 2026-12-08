import { DecodedValue } from "../../shared/decoders/decodedValue";
import { HookEvent } from "../../shared/event/hookEvent";
import { DecodedArgs } from "../../shared/hook/hookManager";
import { HookStackTrace } from "../../shared/platformStackTrace";
import { formatHashCode } from "../../shared/utils";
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

// Matches Java's Long.hashCode() (upper and lower 32 bits XORed).
export function addressHashCode(address: NativePointer): string {
  return formatHashCode(address.and(0xffffffff).toUInt32() ^ address.shr(32).toUInt32());
}
