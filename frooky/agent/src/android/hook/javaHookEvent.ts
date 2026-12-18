import { DecodedValue } from "../../shared/decoders/decodedValue";
import { HookEvent } from "../../shared/event/hookEvent";
import { MethodType } from "../../shared/hook/hook";
import { DecodedArgs } from "../../shared/hook/hookManager";
import { HookStackTrace } from "../../shared/platformStackTrace";
import { hookedClassName, JavaHook } from "./javaHook";
import { toJavaOutput } from "./javaOutputTypes";
import { toJavaTypeName } from "../../shared/inputParsing/inputJavaNames";
import { logTypeName } from "../../shared/logTypeName";

export class JavaHookEvent extends HookEvent {
  readonly type = "hook-java";
  readonly javaClass: string;
  readonly declaringClass?: string;
  readonly method: string;
  readonly methodType: MethodType;

  constructor(
    hook: JavaHook,
    hashCode: string | undefined,
    decodedArgs?: DecodedArgs,
    returnValue?: DecodedValue,
    stackTrace?: HookStackTrace,
    exception?: string,
  ) {
    super(decodedArgs, returnValue, stackTrace, exception);
    this.javaClass = hookedClassName(hook);
    if (hook.inheritedBy) this.declaringClass = String(hook.method.holder.$className);
    this.method = hook.methodName;
    this.methodType = hook.methodType;
    this.hashCode = hashCode;
  }

  protected outputValues(fridaTypes: boolean): Pick<HookEvent, "argsIn" | "argsOut" | "returnValue"> {
    if (fridaTypes) return this;
    return {
      argsIn: this.argsIn?.map(toJavaOutput),
      argsOut: this.argsOut?.map(toJavaOutput),
      returnValue: this.returnValue && toJavaOutput(this.returnValue),
    };
  }

  protected targetFields(fridaTypes: boolean): Record<string, unknown> {
    const { javaClass, declaringClass, method, methodType } = this;
    if (fridaTypes) return { javaClass, declaringClass, method, methodType };
    return { javaClass: toJavaTypeName(javaClass), declaringClass: declaringClass && toJavaTypeName(declaringClass), method, methodType };
  }

  describeTarget(): string {
    return `${logTypeName(this.javaClass)}.${this.method}`;
  }
}
