import { Param } from "../../../shared/decoders/decodable";
import { Hook } from "../../../shared/hook/hook";
import { ObjcMethodSignature } from "../objcTypeEncoding";

export type ObjcMethodType = "instance" | "class";

export interface ObjcHook extends Hook {
  objcClass: string;
  selector: string;
  methodType: ObjcMethodType;
  address: NativePointer;
  methodHandle?: NativePointer;
  params: Param[];
  // From the method's type encoding; determines register classes and swizzle signature regardless of declared params.
  encodedArgTypes: string[];
  encodedReturnType: string;
  structCallTypes?: ObjcMethodSignature["structCallTypes"];
  structLayouts?: ObjcMethodSignature["structLayouts"];
}

export function describeObjcHook(hook: ObjcHook): string {
  return `${hook.methodType === "class" ? "+" : "-"}[${hook.objcClass} ${hook.selector}]`;
}
