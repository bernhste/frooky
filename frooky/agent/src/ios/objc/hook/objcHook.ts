import { Param, RetType } from "../../../shared/decoders/decodable";
import { Hook } from "../../../shared/hook/hook";

export type ObjcMethodType = "instance" | "class";

export interface ObjcHook extends Hook {
  objcClass: string;
  selector: string;
  methodType: ObjcMethodType;
  implementation: NativePointer;
  methodHandle?: NativePointer;
  params: Param[];
  // From the method's type encoding; determines register classes and swizzle signature regardless of declared params.
  encodedArgTypes: string[];
  encodedReturnType: string;
  returns?: RetType;
}

export function describeObjcHook(hook: ObjcHook): string {
  return `${hook.methodType === "class" ? "+" : "-"}[${hook.objcClass} ${hook.selector}]`;
}
