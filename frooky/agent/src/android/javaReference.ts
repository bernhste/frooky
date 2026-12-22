import Java from "frida-java-bridge";
import type { JniEnv } from "./jni";
import { newByteArray } from "./jni";

// A local reference to a new `java.lang.String` or `byte[]`, for a hooked JNI function on the current thread, which releases
// it when that function returns.
export function javaReference(value: string | Uint8Array): NativePointer {
  const env: JniEnv = Java.vm.getEnv();
  if (typeof value === "string") return env.newStringUtf(value);
  const array = newByteArray(value.length);
  const bytes = Memory.alloc(value.length + 1);
  bytes.writeByteArray(Array.from(value));
  env.setByteArrayRegion(array, 0, value.length, bytes);
  return array;
}
