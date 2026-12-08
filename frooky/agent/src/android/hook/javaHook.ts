import Java from "frida-java-bridge";
import { Param } from "../../shared/decoders/decodable";
import { DecoderSettings } from "../../shared/frookySettings";
import { Hook } from "../../shared/hook/hook";

export interface JavaHook extends Hook {
  method: Java.Method;
  methodName: string;
  // Set for an inherited instance method: the subclass named in the hook file, while `method` belongs to the superclass.
  inheritedBy?: Java.Wrapper;
  params?: Param[];
  retTypeSettings?: DecoderSettings;
}

export function hookedClassName(hook: JavaHook): string {
  return String((hook.inheritedBy ?? hook.method.holder).$className);
}
