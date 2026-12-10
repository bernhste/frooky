import { Param } from "../../shared/decoders/decodable";
import { Hook } from "../../shared/hook/hook";

export interface NativeHook extends Hook {
  moduleName: string;
  module: Module;
  symbolName?: string;
  offset?: string;
  symbolAddress: NativePointer;
  params?: Param[];
}
