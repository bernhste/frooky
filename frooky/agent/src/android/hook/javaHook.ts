import type Java from "frida-java-bridge";
import type { Hook, MethodType } from "../../shared/hook/hook";

export interface JavaHook extends Hook {
  method: Java.Method;
  methodName: string;
  methodType: MethodType;
  // Set for an inherited instance method: the subclass named in the hook file, while `method` belongs to the superclass.
  inheritedBy?: Java.Wrapper;
}

export function hookedClassName(hook: JavaHook): string {
  return String((hook.inheritedBy ?? hook.method.holder).$className);
}
