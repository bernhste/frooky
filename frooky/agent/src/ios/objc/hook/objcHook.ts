import type { Param } from "../../../shared/decoders/decodable";
import type { Hook } from "../../../shared/hook/hook";
import type { ObjcMethodSignature } from "../objcTypeEncoding";

export type ObjcMethodType = "instance" | "class";

export interface ObjcHook extends Hook {
  objcClass: string;
  selector: string;
  methodType: ObjcMethodType;
  address: NativePointer;
  methodHandle?: NativePointer;
  // The class that has the method itself, its metaclass for a class method.
  classHandle?: NativePointer;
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
