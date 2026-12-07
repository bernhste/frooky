import { Param, RetType } from "../../../shared/decoders/decodable";
import { Hook } from "../../../shared/hook/hook";

export type ObjcMethodType = "instance" | "class";

// A resolved Objective-C method to hook: the implementation (IMP) of one method of one class
export interface ObjcHook extends Hook {
  // the class that implements the method, e.g. `NSUserDefaults`, also for a class name pattern
  objcClass: string;
  // e.g. `setObject:forKey:`
  selector: string;
  methodType: ObjcMethodType;
  implementation: NativePointer;
  methodHandle?: NativePointer;
  // the explicit arguments, without `self` and `_cmd`
  params: Param[];
  // undefined for a method that returns `void`
  returns?: RetType;
}

// e.g. `-[NSUserDefaults setObject:forKey:]`
export function describeObjcHook(hook: ObjcHook): string {
  return `${hook.methodType === "class" ? "+" : "-"}[${hook.objcClass} ${hook.selector}]`;
}
