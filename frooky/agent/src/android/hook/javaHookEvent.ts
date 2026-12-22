import type { DecodedArgs, DecodedValue } from "../../shared/decoders/decodedValue";
import { HookEvent } from "../../shared/event/hookEvent";
import type { MethodType } from "../../shared/hook/hook";
import type { HookStackTrace } from "../../shared/platformStackTrace";
import type { JavaHook } from "./javaHook";
import { hookedClassName } from "./javaHook";
import { toJavaOutput } from "./javaOutputTypes";
import { toJavaTypeName } from "../../shared/inputParsing/inputJavaNames";
import { logTypeName } from "../../shared/logTypeName";

export class JavaHookEvent extends HookEvent {
  declare protected readonly hook: JavaHook;

  constructor(
    hook: JavaHook,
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
    return "java" as const;
  }

  get javaClass(): string {
    return hookedClassName(this.hook);
  }

  get declaringClass(): string | undefined {
    return this.hook.inheritedBy && String(this.hook.method.holder.$className);
  }

  get method(): string {
    return this.hook.methodName;
  }

  get methodType(): MethodType {
    return this.hook.methodType;
  }

  protected override outputValues(fridaTypes: boolean): Pick<HookEvent, "argsIn" | "argsOut" | "returnValue"> {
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

  // With the types of the parameters, which tell the overloads of a method apart.
  static targetOf(hook: JavaHook, fridaTypes: boolean): Record<string, unknown> {
    const params = hook.method.argumentTypes.map((type) => String(type.className ?? type.name));
    return { ...new JavaHookEvent(hook, undefined).targetFields(fridaTypes), params: fridaTypes ? params : params.map(toJavaTypeName) };
  }

  describeTarget(): string {
    return `${logTypeName(this.javaClass)}.${this.method}`;
  }
}
