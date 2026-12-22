import { NativeDecoderResolver } from "../native/decoders/nativeDecoderResolver";
import { isJniReferenceType } from "../native/decoders/nativeFridaType";
import { Decoder } from "../shared/decoders/baseDecoder";
import type { Decodable } from "../shared/decoders/decodable";
import type { DecodedValue } from "../shared/decoders/decodedValue";
import type { DecoderResolver } from "../shared/decoders/decoderResolver";
import { toJavaTypeName } from "../shared/inputParsing/inputJavaNames";
import { formatHashCode } from "../shared/utils";
import { identityHashCode, isExceptionPending, RuntimeClassName } from "./jni";

// A JNI reference to an object differs from call to call, so the object is identified as in the events of Java hooks.
class JniHashCodeDecoder extends Decoder<NativePointer> {
  readonly decoderName = "JniHashCodeDecoder";
  override readonly description =
    "Decodes a JNI reference as the class of its object, with its identity hash code as `hashCode`, as in the events of Java hooks.";

  private readonly runtimeClassName = new RuntimeClassName();

  constructor(
    decodable: Decodable,
    private readonly referenceDecoder: Decoder<NativePointer>,
  ) {
    super(decodable);
  }

  decode(value: NativePointer): DecodedValue {
    if (value.isNull()) return { type: this.type, name: this.name, value: null };
    if (isExceptionPending()) return this.referenceDecoder.decode(value);
    const className = toJavaTypeName(this.runtimeClassName.of(value));
    return { type: this.type, name: this.name, value: className, hashCode: formatHashCode(identityHashCode(value)) };
  }
}

export const AndroidNativeDecoderResolver: DecoderResolver<NativePointer> = {
  resolveDecoder(decodable: Decodable): Decoder<NativePointer> {
    if (decodable.settings.decoder !== "hashCode" || !isJniReferenceType(decodable.type)) return NativeDecoderResolver.resolveDecoder(decodable);
    const withoutDecoder = { ...decodable, settings: { ...decodable.settings, decoder: undefined } };
    return new JniHashCodeDecoder(decodable, NativeDecoderResolver.resolveDecoder(withoutDecoder));
  },
};
