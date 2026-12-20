import Java from "frida-java-bridge";
import { DecodedValue } from "../../../shared/decoders/decodedValue";
import { ByteFormat, DecoderSettings } from "../../../shared/frookySettings";
import { logger } from "../../../shared/logger";
import { formatBytes, formatHashCode, readBytesLimited } from "../../../shared/utils";
import { classFactoryOf } from "../../javaClassFactories";
import { identityHashCode } from "../../jni";
import { JavaDecoderResolver } from "../javaDecoderResolver";

const classCache = new Map<string, Java.Wrapper>();

export function useJavaClass(className: string): Java.Wrapper {
  let javaClass = classCache.get(className);
  if (!javaClass) {
    javaClass = Java.use(className);
    classCache.set(className, javaClass);
  }
  return javaClass;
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

// Computed via Frida Checksum instead of MessageDigest so MessageDigest hooks do not fire.
export function javaBytesSha256(bytes: Java.Wrapper | null): string | null {
  if (bytes == null) return null;
  const [data] = readBytesLimited(bytes as unknown as ArrayLike<number>, Infinity);
  return Checksum.compute("sha256", data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer);
}

export function javaDateToIso(date: Java.Wrapper | null): string | null {
  if (date == null) return null;
  return new Date(Number(date.getTime())).toISOString();
}

export function decodeNested(value: Java.Wrapper | null, name: string, settings: DecoderSettings): DecodedValue {
  if (value == null) return { type: "null", name, value: null };
  const decoder = JavaDecoderResolver.resolveDecoder({ type: value.$className, name, settings });
  return { ...decoder.decode(value), name };
}
