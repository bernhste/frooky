import { DecodedValue } from "../../../shared/decoders/decodedValue";
import { HookEvent } from "../../../shared/event/hookEvent";
import { DecodedArgs } from "../../../shared/hook/hookManager";
import { HookStackTrace } from "../../../shared/platformStackTrace";
import { ObjcHook, ObjcMethodType } from "./objcHook";

export class ObjcHookEvent extends HookEvent {
  readonly type = "hook-objc";
  readonly objcClass: string;
  readonly method: string;
  readonly methodType: ObjcMethodType;

  constructor(
    hook: ObjcHook,
    hashCode: string | undefined,
    decodedArgs?: DecodedArgs,
    returnValue?: DecodedValue,
    stackTrace?: HookStackTrace,
    exception?: string,
  ) {
    super(decodedArgs, returnValue, stackTrace, exception);
    this.objcClass = hook.objcClass;
    this.method = hook.selector;
    this.methodType = hook.methodType;
    this.hashCode = hashCode;
  }

  protected targetFields(): Record<string, unknown> {
    return { objcClass: this.objcClass, method: this.method, methodType: this.methodType };
  }

  describeTarget(): string {
    return `${this.methodType === "class" ? "+" : "-"}[${this.objcClass} ${this.method}]`;
  }
}
