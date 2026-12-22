import type { JavaField } from "../../jni";
import { JavaMethod } from "../../jni";
import { stringOrNull } from "./javaReferences";
import { useJavaClass } from "./javaValues";

const getProviderName = new JavaMethod("java.security.Provider", "getName", "()Ljava/lang/String;");

// Cipher, Mac, and Signature choose their provider lazily on init() or first use. Calling provider-dependent getters
// (getProvider(), getIV(), getBlockSize(), getMacLength()) beforehand forces early provider selection, which can
// break a later init() (e.g. with an Android Keystore key). Decoders read private fields until a provider is chosen.
export function chosenProviderName(engine: NativePointer, providerField: JavaField): string | null {
  const provider = providerField.read(engine);
  return provider.isNull() ? null : stringOrNull(getProviderName.call(provider));
}

// Names the values of static final int fields of a class.
export class ConstantNames {
  private names?: Map<number, string>;

  constructor(
    private readonly className: string,
    private readonly fields: string[],
  ) {}

  nameOf(value: number): string | number {
    const javaClass = useJavaClass(this.className);
    this.names ??= new Map(this.fields.map((field) => [javaClass[field].value, field]));
    return this.names.get(value) ?? value;
  }
}
