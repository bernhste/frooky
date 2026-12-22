import Java from "frida-java-bridge";
import type { FrookyAgent } from "../../FrookyAgent";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../../shared/defaultValues";
import type { JavaHookDeclaration } from "../../shared/hook/hookDeclaration";
import type { PlatformStackTrace } from "../../shared/platformStackTrace";
import { sleepMilliseconds } from "../../shared/utils";
import type { LaterHooks, Resolution, Waiting } from "../../shared/hook/hookManager";
import { isWaiting } from "../../shared/hook/hookManager";
import type { JavaHook } from "./javaHook";

// resolveHooks() installs nothing, so it can run against always-loaded classes like java.lang.String
export const stackTrace: PlatformStackTrace = { build: () => ({ javaStackTrace: [], nativeStackTrace: [] }) };
export const frookyAgent = {} as FrookyAgent;

// true if `promise` hasn't settled within 100 ms
export async function isPending(promise: Promise<unknown>): Promise<boolean> {
  return Promise.race([promise.then(() => false), sleepMilliseconds(100).then(() => true)]);
}

// what a Resolution that waits for its class or module waits on: `waiting` settles once that loads
export async function waitingOf<T>(resolution: Resolution<T>): Promise<Waiting<T>> {
  const result = await resolution;
  if (!isWaiting(result)) throw new Error("expected the hook to wait for its class or module");
  return result;
}

// the result of a Resolution, also one that comes later
export async function eventually<T>(resolution: Resolution<T>): Promise<T> {
  const result = await resolution;
  return isWaiting(result) ? result.waiting : result;
}

// the results of Resolutions that the first lookup or the lookups at targetReady decide
export async function resultsOf<T>(resolutions: Resolution<T>[]): Promise<T[]> {
  return Promise.all(
    resolutions.map(async (resolution) => {
      const result = await resolution;
      if (isWaiting(result)) throw new Error("expected a result, not a hook that waits for its class or module");
      return result;
    }),
  );
}

export function identityHashCode(object: Java.Wrapper): number {
  return Java.use("java.lang.System").identityHashCode(object);
}

export function javaHook(javaClass: string, method: string): JavaHookDeclaration {
  return { javaClass, method, hookSettings: DEFAULT_HOOK_SETTINGS, decoderSettings: DEFAULT_BASE_DECODER_SETTINGS };
}

export const greetMethod = { greet: { returnType: "java.lang.String", argumentTypes: [], implementation: () => "hi" } };

// the declaring class of each hook
export function holders(hooks: JavaHook[] | null): string[] {
  return (hooks ?? []).map((hook) => hook.method.holder.$className);
}

// LaterHooks that records what it is given, by declaration index, and `remove(i)`, which removes declaration `i`
export function removableLaterHooks(): LaterHooks<JavaHook[]> & { added: [number, JavaHook[]][]; remove: (index?: number) => void } {
  const removed = new Set<number>();
  const cancellations = new Map<number, (() => void)[]>();
  const later = {
    added: [] as [number, JavaHook[]][],
    wanted: (index: number) => !removed.has(index),
    installed: (index: number, hooks: JavaHook[]) => {
      later.added.push([index, hooks]);
    },
    onRemoved: (index: number, cancel: () => void) => {
      if (removed.has(index)) cancel();
      else cancellations.set(index, [...(cancellations.get(index) ?? []), cancel]);
    },
    remove: (index = 0) => {
      removed.add(index);
      for (const cancel of cancellations.get(index) ?? []) cancel();
      cancellations.delete(index);
    },
  };
  return later;
}
