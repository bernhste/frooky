import { RetType } from "../decoders/decodable";
import { HookSettings, BaseDecoderSettings } from "../frookySettings";

// What a hook declaration hooks: Java methods (Android), Objective-C or Swift methods (iOS), or native functions.
// Prefixes the fingerprint of a declaration, e.g. `objc:{...}`.
export type HookKind = "java" | "objc" | "swift" | "native";

// The kind of the hooks in a hook collection of a hook file, by its key
export function collectionHookKind(collection: object): HookKind {
  if ("javaClass" in collection) return "java";
  if ("objcClass" in collection) return "objc";
  if ("swiftClass" in collection || "swiftStruct" in collection || "swiftEnum" in collection) return "swift";
  return "native";
}

// Hook kinds that hook methods; `native` hooks functions
export function hooksMethods(kind: string): boolean {
  return kind !== "native";
}

export interface Hook {
  hookSettings: HookSettings;
  decoderSettings: BaseDecoderSettings;
  returns?: RetType;
  // calls dropped by the callerFilter or an argFilter, for the host's hook statistics
  filteredCalls?: number;
  // calls dropped in native code before reaching JS, while counted there (see NativeFilteredListener)
  nativeFilteredCalls?: () => number;
}

export function filteredCallCount(hook: Hook): number {
  return (hook.filteredCalls ?? 0) + (hook.nativeFilteredCalls?.() ?? 0);
}

// Moves the calls a NativeFilteredListener dropped for `hook` into its own count, before that listener goes
export function keepNativeFilteredCalls(hook: Hook): void {
  hook.filteredCalls = filteredCallCount(hook);
  hook.nativeFilteredCalls = undefined;
}

// a field on the hook, as it runs for most calls of a hot function
export function countFilteredCall(hook: Hook): void {
  hook.filteredCalls = (hook.filteredCalls ?? 0) + 1;
}
