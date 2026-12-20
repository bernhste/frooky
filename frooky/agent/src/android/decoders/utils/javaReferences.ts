import Java from "frida-java-bridge";
import { Decoder } from "../../../shared/decoders/baseDecoder";
import { DecodedValue } from "../../../shared/decoders/decodedValue";
import { DecoderSettings } from "../../../shared/frookySettings";
import { truncateString } from "../../../shared/utils";
import { JavaDecoderResolver } from "../javaDecoderResolver";
import { JAVA_STRING, javaText, readJavaString, RuntimeClassName } from "../../jni";
import { useJavaClass } from "./javaValues";

type ArrayType = { fromJni(handle: NativePointer, env: Java.Env, owned: boolean): Java.Wrapper };

const PRIMITIVE_ARRAY = /^\[[ZBCSIJFD]$/;

// The value that a decoder gets for a reference. The bridge wraps an array only as an array if it knows the type.
// It keeps arrays of objects as objects, as the bridge would read all of their elements, and ArrayDecoder only `maxItems`.
export function wrapReference(reference: NativePointer, className: string): Java.Wrapper {
  if (!PRIMITIVE_ARRAY.test(className)) return Java.cast(reference, useJavaClass("java.lang.Object"));
  const classFactory = Java.classFactory as unknown as { _getType(typeName: string): ArrayType };
  return classFactory._getType(className).fromJni(reference, Java.vm.getEnv(), true);
}

export function javaTextOf(reference: NativePointer, className: string, maxLength: number): string {
  return truncateString(className === JAVA_STRING ? readJavaString(reference, maxLength) : javaText(reference, maxLength), maxLength);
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
