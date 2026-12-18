import { Param } from "../../shared/decoders/decodable";
import { DecodedValue } from "../../shared/decoders/decodedValue";
import { HookEvent } from "../../shared/event/hookEvent";
import { MethodType } from "../../shared/hook/hook";
import { DecodedArgs } from "../../shared/hook/hookManager";
import { HookStackTrace } from "../../shared/platformStackTrace";
import { hookedClassName, JavaHook } from "./javaHook";
import { toJavaOutput } from "./javaOutputTypes";

export class JavaHookEvent extends HookEvent {
  readonly type = "hook-java";
  readonly javaClass: string;
  readonly declaringClass?: string;
  readonly method: string;
  readonly methodType: MethodType;
  private readonly params: Param[];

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
    this.params = hook.params ?? [];
  }

  protected outputValues(fridaTypes: boolean): Pick<HookEvent, "argsIn" | "argsOut" | "returnValue"> {
    if (fridaTypes) return this;
    const paramsIn = this.params.filter(({ direction }) => direction !== "out");
    const paramsOut = this.params.filter(({ direction }) => direction !== "in");
    return {
      argsIn: this.argsIn?.map((arg, i) => toJavaOutput(arg, paramsIn[i])),
      argsOut: this.argsOut?.map((arg, i) => toJavaOutput(arg, paramsOut[i])),
      returnValue: this.returnValue && toJavaOutput(this.returnValue),
    };
  }

  protected targetFields(): Record<string, unknown> {
    return { javaClass: this.javaClass, declaringClass: this.declaringClass, method: this.method, methodType: this.methodType };
  }

  describeTarget(): string {
    return `${this.javaClass}.${this.method}`;
  }
}
