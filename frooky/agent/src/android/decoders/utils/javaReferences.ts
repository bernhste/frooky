import Java from "frida-java-bridge";
import type { Decoder } from "../../../shared/decoders/baseDecoder";
import type { DecodedValue } from "../../../shared/decoders/decodedValue";
import type { DecoderSettings } from "../../../shared/frookySettings";
import { toHex } from "../../../shared/bytes";
import { truncateString } from "../../../shared/utils";
import { JavaDecoderResolver } from "../javaDecoderResolver";
import { JAVA_STRING, javaText, JavaMethod, readByteArray, readJavaString, RuntimeClassName } from "../../jni";
import { borrowAs } from "./javaValues";

type ArrayType = { fromJni(handle: NativePointer, env: Java.Env, owned: boolean): Java.Wrapper };

const PRIMITIVE_ARRAY = /^\[[ZBCSIJFD]$/;

// The value that a decoder gets for a reference. The bridge wraps an array only as an array if it knows the type.
// It keeps arrays of objects as objects, as the bridge would read all of their elements, and ArrayDecoder only `maxItems`.
// Only valid as long as `reference`, see borrowAs().
export function wrapReference(reference: NativePointer, className: string): Java.Wrapper {
  if (!PRIMITIVE_ARRAY.test(className)) return borrowAs(reference, "java.lang.Object");
  const classFactory = Java.classFactory as unknown as { _getType(typeName: string): ArrayType };
  return classFactory._getType(className).fromJni(reference, Java.vm.getEnv(), false);
}

export function javaTextOf(reference: NativePointer, className: string, maxLength: number): string {
  return truncateString(className === JAVA_STRING ? readJavaString(reference, maxLength) : javaText(reference, maxLength), maxLength);
}

export function stringOrNull(string: NativePointer): string | null {
  return string.isNull() ? null : readJavaString(string, Infinity);
}

export function bytesAsHex(bytes: NativePointer, maxLength: number): string | null {
  if (bytes.isNull()) return null;
  const [data, truncated] = readByteArray(bytes, maxLength);
  return toHex(data) + (truncated ? "..." : "");
}

const getKeyAlgorithm = new JavaMethod("java.security.Key", "getAlgorithm", "()Ljava/lang/String;");

export function keyAlgorithm(key: NativePointer): string | null {
  return stringOrNull(getKeyAlgorithm.call(key));
}

// Computed via Frida Checksum instead of MessageDigest so MessageDigest hooks do not fire.
export function bytesAsSha256(bytes: NativePointer): string | null {
  return bytes.isNull() ? null : Checksum.compute("sha256", readByteArray(bytes, Infinity)[0].buffer as ArrayBuffer);
}

const getTime = new JavaMethod<Int64>("java.util.Date", "getTime", "()J", "int64");

export function dateAsIso(date: NativePointer): string | null {
  return date.isNull() ? null : new Date(Number(getTime.call(date))).toISOString();
}

// Read without a wrapper, which takes most of the time of such a small value.
const DECODED_AS_TEXT = new Set([
  JAVA_STRING,
  ...["Boolean", "Byte", "Character", "Short", "Integer", "Long", "Float", "Double"].map((name) => `java.lang.${name}`),
]);

// Decodes the elements or entries of one value, each by its runtime class.
export class ElementDecoder {
  private readonly runtimeClassName = new RuntimeClassName();
  private readonly decoders = new Map<string, Decoder<Java.Wrapper>>();
  private elementCount = 0;

  constructor(
    private readonly settings: DecoderSettings,
    private readonly name?: string,
  ) {}

  get classNames(): string[] {
    return [...this.decoders.keys()];
  }

  get cacheHits(): number {
    return this.elementCount - this.decoders.size;
  }

  decode(reference: NativePointer): DecodedValue {
    if (reference.isNull()) return { type: "null", name: this.name, value: null };
    const className = this.runtimeClassName.of(reference);
    let decoder = this.decoders.get(className);
    if (!decoder) {
      decoder = JavaDecoderResolver.resolveDecoder({ type: className, name: this.name, settings: this.settings });
      this.decoders.set(className, decoder);
    }
    this.elementCount++;
    if (DECODED_AS_TEXT.has(className) && !this.settings.decoder) {
      return { type: className, name: this.name, value: javaTextOf(reference, className, this.settings.maxLength) };
    }
    return decoder.decode(wrapReference(reference, className));
  }
}
