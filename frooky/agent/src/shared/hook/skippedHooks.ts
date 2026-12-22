import type { HookKind } from "./hook";

export type SkippedHook = { kind: HookKind; target: Record<string, unknown>; reason: string };

let collected: SkippedHook[] | undefined;

// A hook that frooky doesn't install on purpose. Only recorded while a hook file is being read.
export function reportSkippedHook(skipped: SkippedHook): void {
  collected?.push(skipped);
}

export function collectSkippedHooks<T>(run: () => T): { result: T; skipped: SkippedHook[] } {
  const outer = collected;
  const skipped: SkippedHook[] = (collected = []);
  try {
    return { result: run(), skipped };
  } finally {
    collected = outer;
  }
}

const TARGET_KEYS = ["javaClass", "objcClass", "swiftType", "module", "method", "symbol", "offset"] as const;

// The fields of a hook declaration that name what it hooks, which can be a pattern.
export function declaredTargetFields(kind: HookKind, declaration: unknown): Record<string, unknown> {
  const declared = declaration as Record<string, unknown>;
  const target: Record<string, unknown> = {};
  for (const key of TARGET_KEYS) {
    if (declared[key] !== undefined) target[key] = declared[key];
  }
  const params = declared.params as { type?: unknown }[] | undefined;
  // Only in these kinds do the parameters choose the overload.
  if ((kind === "java" || kind === "swift") && Array.isArray(params)) target.params = params.map((param) => param.type);
  return target;
}
