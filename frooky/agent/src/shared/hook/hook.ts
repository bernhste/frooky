import type { Param, RetType } from "../decoders/decodable";
import type { HookSettings, BaseDecoderSettings } from "../frookySettings";

export type HookKind = "java" | "objc" | "swift" | "native";

export type MethodType = "static" | "instance";

export interface Hook {
  hookSettings: HookSettings;
  decoderSettings: BaseDecoderSettings;
  params?: Param[];
  returns?: RetType;
  filteredCalls?: number;
  recordedCalls?: number;
  // Summed whole-ms Date.now() deltas: avoids the 10x overhead of NativeFunction clock_gettime().
  decodeMs?: number;
  // Counts calls dropped in native code before reaching JS (see NativeFilteredListener).
  nativeFilteredCalls?: () => number;
  // The id of the hook file, and the JSON text of `hookFiles` in the events. Set when the hook is installed.
  hookFile?: string;
  hookFilesText?: string;
}

export function filteredCallCount(hook: Hook): number {
  return (hook.filteredCalls ?? 0) + (hook.nativeFilteredCalls?.() ?? 0);
}

export function keepNativeFilteredCalls(hook: Hook): void {
  hook.filteredCalls = filteredCallCount(hook);
  hook.nativeFilteredCalls = undefined;
}

// The counters are stored directly on the hook because they run on hot paths.
export function countRecordedCall(hook: Hook, decodeMs: number): void {
  hook.recordedCalls = (hook.recordedCalls ?? 0) + 1;
  hook.decodeMs = (hook.decodeMs ?? 0) + decodeMs;
}

export function countFilteredCall(hook: Hook): void {
  hook.filteredCalls = (hook.filteredCalls ?? 0) + 1;
}
