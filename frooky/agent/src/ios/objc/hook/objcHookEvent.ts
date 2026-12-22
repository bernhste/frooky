import type { DecodedArgs, DecodedValue } from "../../../shared/decoders/decodedValue";
import { HookEvent } from "../../../shared/event/hookEvent";
import type { HookStackTrace } from "../../../shared/platformStackTrace";
import type { ObjcHook, ObjcMethodType } from "./objcHook";

export class ObjcHookEvent extends HookEvent {
  declare protected readonly hook: ObjcHook;

  constructor(
    hook: ObjcHook,
    hashCode: string | undefined,
    decodedArgs?: DecodedArgs,
    returnValue?: DecodedValue,
    stackTrace?: HookStackTrace,
    exception?: string,
  ) {
    super(decodedArgs, returnValue, stackTrace, exception, hashCode);
    this.hook = hook;
  }

  get kind() {
    return "objc" as const;
  }

  get objcClass(): string {
    return this.hook.objcClass;
  }

  get method(): string {
    return this.hook.selector;
  }

  get methodType(): ObjcMethodType {
    return this.hook.methodType;
  }

  protected targetFields(): Record<string, unknown> {
    return { objcClass: this.objcClass, method: this.method, methodType: this.methodType };
  }

  static targetOf(hook: ObjcHook): Record<string, unknown> {
    return new ObjcHookEvent(hook, undefined).targetFields();
  }

  describeTarget(): string {
    return `${this.methodType === "class" ? "+" : "-"}[${this.objcClass} ${this.method}]`;
  }
}
