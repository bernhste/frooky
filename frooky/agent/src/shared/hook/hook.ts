import { RetType } from "../decoders/decodable";
import { HookSettings, BaseDecoderSettings } from "../frookySettings";

export type HookKind = "java" | "objc" | "swift" | "native";

export function collectionHookKind(collection: object): HookKind {
  if ("javaClass" in collection) return "java";
  if ("objcClass" in collection) return "objc";
  if ("swiftClass" in collection || "swiftStruct" in collection || "swiftEnum" in collection) return "swift";
  return "native";
}

export function hooksMethods(kind: string): boolean {
  return kind !== "native";
}

export interface Hook {
  hookSettings: HookSettings;
  decoderSettings: BaseDecoderSettings;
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
