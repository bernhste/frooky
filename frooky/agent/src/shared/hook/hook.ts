import { Param, RetType } from "../decoders/decodable";
import { HookSettings, BaseDecoderSettings } from "../frookySettings";

export type HookKind = "java" | "objc" | "swift" | "native";

export type MethodType = "static" | "instance";

export interface Hook {
  hookSettings: HookSettings;
  decoderSettings: BaseDecoderSettings;
  params?: Param[];
  returns?: RetType;
  filteredCalls?: number;
  // Counts calls dropped in native code before reaching JS (see NativeFilteredListener).
  nativeFilteredCalls?: () => number;
}

export function filteredCallCount(hook: Hook): number {
  return (hook.filteredCalls ?? 0) + (hook.nativeFilteredCalls?.() ?? 0);
}

export function keepNativeFilteredCalls(hook: Hook): void {
  hook.filteredCalls = filteredCallCount(hook);
  hook.nativeFilteredCalls = undefined;
}

// Stored directly on the hook because it runs on hot paths.
export function countFilteredCall(hook: Hook): void {
  hook.filteredCalls = (hook.filteredCalls ?? 0) + 1;
}
