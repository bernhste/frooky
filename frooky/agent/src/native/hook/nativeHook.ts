import { Param } from "../../shared/decoders/decodable";
import { Hook } from "../../shared/hook/hook";

export interface NativeHook extends Hook {
  moduleName: string;
  module: Module;
  symbolName?: string;
  offset?: string;
  symbolAddress: NativePointer;
  params?: Param[];
  listener?: InvocationListener;
}

// Maximum bytes Interceptor overwrites at a hooked entry (absolute jump on x86_64/arm64).
export const INTERCEPTOR_PATCH_BYTES = 16;
