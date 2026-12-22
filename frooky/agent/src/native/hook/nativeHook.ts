import type { Hook } from "../../shared/hook/hook";

export interface NativeHook extends Hook {
  moduleName: string;
  module: Module;
  symbolName?: string;
  offset?: string;
  address: NativePointer;
}
