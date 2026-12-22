import Java from "frida-java-bridge";
import type { ByteFormat } from "../../../shared/frookySettings";
import { logger } from "../../../shared/logger";
import { formatBytes, readBytesLimited } from "../../../shared/bytes";
import { formatHashCode } from "../../../shared/utils";
import { classFactoryOf } from "../../javaClassFactories";
import { identityHashCode } from "../../jni";

const classCache = new Map<string, Java.Wrapper>();

export function useJavaClass(className: string): Java.Wrapper {
  let javaClass = classCache.get(className);
  if (!javaClass) {
    javaClass = Java.use(className);
    classCache.set(className, javaClass);
  }
  return javaClass;
}

type CastWithOwnership = { cast(object: Java.Wrapper | NativePointer, javaClass: Java.Wrapper, owned: boolean): Java.Wrapper };

// Only valid as long as the reference of `object`. Java.cast() creates a global reference that Frida deletes later on its
// JS thread, and the app's threads wait for that: ~50 us per call on ARM64 emulators.
export function borrowAs(object: Java.Wrapper | NativePointer, className: string): Java.Wrapper {
  return (Java.classFactory as unknown as CastWithOwnership).cast(object, useJavaClass(className), false);
}

// Use System.identityHashCode() instead of hashCode() to avoid running app code or changing on mutation.
export function javaIdentityHashCode(instance: Java.Wrapper): string {
  const handle = objectHandle(instance);
  return formatHashCode(handle ? identityHashCode(handle) : useJavaClass("java.lang.System").identityHashCode(instance));
}

// The JNI reference of a wrapped object, which arrays don't have.
export function objectHandle(value: Java.Wrapper): NativePointer | undefined {
  const handle: unknown = value.$h;
  return handle instanceof NativePointer ? handle : undefined;
}

export function useClassOf(instance: Java.Wrapper, className: string): Java.Wrapper {
  let javaClass = classCache.get(className);
  if (!javaClass) {
    try {
      javaClass = Java.use(className);
    } catch {
      const loader = Java.cast(instance, useJavaClass("java.lang.Object")).getClass().getClassLoader();
      javaClass = classFactoryOf(loader).use(className);
    }
    classCache.set(className, javaClass);
  }
  return javaClass;
}

export function decodeFields(what: string, fields: Record<string, () => unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [name, read] of Object.entries(fields)) {
    try {
      const value = read();
      result[name] = value === undefined ? null : value;
    } catch (e) {
      logger.debug(`Unable to read ${what}.${name}: ${e}`);
      result[name] = null;
    }
  }
  return result;
}

export function formatJavaBytes(bytes: Java.Wrapper | null, maxLength: number, byteFormat: ByteFormat = "auto"): string | null {
  if (bytes == null) return null;
  const [data, truncated] = readBytesLimited(bytes as unknown as ArrayLike<number>, maxLength);
  return formatBytes(data, byteFormat, truncated);
}

export function javaBytesToHex(bytes: Java.Wrapper | null, maxLength: number): string | null {
  return formatJavaBytes(bytes, maxLength, "hex");
}
