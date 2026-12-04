import { DecodedValue } from "../../../shared/decoders/decodedValue";
import { HookEvent } from "../../../shared/event/hookEvent";
import { DecodedArgs } from "../../../shared/hook/hookManager";
import { HookStackTrace } from "../../../shared/platformStackTrace";
import { ObjcHook, ObjcMethodType } from "./objcHook";

export class ObjcHookEvent extends HookEvent {
  readonly objcClass: string;
  // the selector, e.g. `setObject:forKey:`
  readonly method: string;
  readonly methodType: ObjcMethodType;

  constructor(hook: ObjcHook, hashCode: string | undefined, decodedArgs?: DecodedArgs, returnValue?: DecodedValue, stackTrace?: HookStackTrace) {
    super(decodedArgs, returnValue, stackTrace);
    this.type += "-objc";
    this.objcClass = hook.objcClass;
    this.method = hook.selector;
    this.methodType = hook.methodType;
    this.hashCode = hashCode;
  }

  protected targetFields(): Record<string, unknown> {
    return { objcClass: this.objcClass, method: this.method, methodType: this.methodType };
  }
}
