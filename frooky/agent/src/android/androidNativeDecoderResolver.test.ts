import Java from "frida-java-bridge";
import { DEFAULT_DECODER_SETTINGS } from "../shared/defaultValues";
import { formatHashCode } from "../shared/utils";
import { AndroidNativeDecoderResolver } from "./androidNativeDecoderResolver";
import { JniEnv } from "./jni";

const decoderFor = (type: string, decoder?: "hashCode") =>
  AndroidNativeDecoderResolver.resolveDecoder({ type, name: "thiz", settings: { ...DEFAULT_DECODER_SETTINGS, decoder } });

const identityHash = (value: Java.Wrapper): string => formatHashCode(Java.use("java.lang.System").identityHashCode(value));

describe("AndroidNativeDecoderResolver", () => {
  describe("decoder: hashCode", () => {
    it("decodes a JNI reference as the class of its object, with its identity hash code as hashCode", () => {
      const value = Java.use("java.math.BigInteger").$new("42");

      expect(decoderFor("jobject", "hashCode").decode(value.$h)).toEqual({
        type: "jobject",
        name: "thiz",
        value: "java.math.BigInteger",
        hashCode: identityHash(value),
      });
    });

    it("gives two references to the same object the same hashCode", () => {
      const env: JniEnv = Java.vm.getEnv();
      const value = Java.use("java.lang.Object").$new();
      const second = env.newGlobalRef(value.$h);
      const decoder = decoderFor("jobject", "hashCode");

      try {
        expect(second).not.toEqual(value.$h);
        expect(decoder.decode(second)).toEqual(decoder.decode(value.$h));
      } finally {
        env.deleteGlobalRef(second);
      }
    });

    it("names a nested class and an array as the events of Java hooks do", () => {
      const entry = Java.use("java.util.AbstractMap$SimpleEntry").$new("key", "value");
      const ints = Java.use("java.lang.reflect.Array").newInstance(Java.use("java.lang.Integer").TYPE.value, 1);

      expect(decoderFor("jobject", "hashCode").decode(entry.$h).value).toBe("java.util.AbstractMap.SimpleEntry");
      expect(decoderFor("jintArray", "hashCode").decode(ints.$h).value).toBe("int[]");
    });

    it("decodes a NULL reference as null", () => {
      expect(decoderFor("jobject", "hashCode").decode(NULL)).toEqual({ type: "jobject", name: "thiz", value: null });
    });

    it("decodes a reference as its address while an exception is pending", () => {
      const env = Java.vm.getEnv();
      const value = Java.use("java.lang.Object").$new();
      const exception = Java.use("java.lang.IllegalStateException").$new("pending");

      env.throw(exception.$h);
      try {
        expect(decoderFor("jobject", "hashCode").decode(value.$h)).toEqual({ type: "jobject", name: "thiz", value: value.$h.toString() });
      } finally {
        env.exceptionClear();
      }
    });

    it("throws for a pointer that is no reference to an object", () => {
      expect(() => decoderFor("SSL *", "hashCode")).toThrow("jobject");
      expect(() => decoderFor("jmethodID", "hashCode")).toThrow("jobject");
    });
  });

  it("decodes a JNI reference without a decoder as its address", () => {
    const value = Java.use("java.lang.Object").$new();

    expect(decoderFor("jobject").decode(value.$h).value).toBe(value.$h.toString());
  });
});

export {};
