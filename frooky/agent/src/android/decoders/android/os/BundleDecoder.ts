import type Java from "frida-java-bridge";
import { addEntry } from "../../../../shared/utils";
import { childSettings, expansionLimit, RecursiveDecoder } from "../../../../shared/decoders/recursiveDecoder";
import type { DecodedValue } from "../../../../shared/decoders/decodedValue";
import type { DecoderSettings } from "../../../../shared/frookySettings";
import { decodePrimitiveArray } from "../../builtin/ArrayDecoder";
import { ReferenceTypeDecoder } from "../../builtin/ReferenceTypeDecoder";
import { JavaDecoderResolver } from "../../javaDecoderResolver";
import { JAVA_STRING, arrayLength, inLocalFrame, JavaMethod, readJavaString, RuntimeClassName, visitArray, visitElements } from "../../../jni";
import { javaTextOf, wrapReference } from "../../utils/javaReferences";
import { formatJavaBytes } from "../../utils/javaValues";

const keySet = new JavaMethod("android.os.BaseBundle", "keySet", "()Ljava/util/Set;");
const get = new JavaMethod("android.os.BaseBundle", "get", "(Ljava/lang/String;)Ljava/lang/Object;");

type Boxed = { type: string; unbox: (value: NativePointer) => unknown };

function boxed<T>(
  className: string,
  type: string,
  signature: string,
  jniType: ConstructorParameters<typeof JavaMethod>[3],
  convert: (value: T) => unknown,
) {
  const unboxed = new JavaMethod<T>(className, `${type}Value`, `()${signature}`, jniType);
  return { type, unbox: (value: NativePointer) => convert(unboxed.call(value)) };
}

const asIs = (value: number) => value;
const BOXED_TYPES: Record<string, Boxed> = {
  "java.lang.Boolean": boxed("java.lang.Boolean", "boolean", "Z", "uint8", (value: number) => value !== 0),
  "java.lang.Byte": boxed("java.lang.Byte", "byte", "B", "int8", asIs),
  "java.lang.Character": boxed("java.lang.Character", "char", "C", "uint16", (value: number) => String.fromCharCode(value)),
  "java.lang.Short": boxed("java.lang.Short", "short", "S", "int16", asIs),
  "java.lang.Integer": boxed("java.lang.Integer", "int", "I", "int32", asIs),
  "java.lang.Long": boxed("java.lang.Long", "long", "J", "int64", (value: Int64) => value),
  "java.lang.Float": boxed("java.lang.Float", "float", "F", "float", asIs),
  "java.lang.Double": boxed("java.lang.Double", "double", "D", "double", asIs),
};

export class BundleDecoder extends RecursiveDecoder<Java.Wrapper> {
  readonly decoderName = "BundleDecoder";
  override readonly description =
    "Decodes an `android.os.Bundle` or `PersistableBundle` into its key/value pairs, including typed arrays and nested bundles.";

  private readonly runtimeClassName = new RuntimeClassName();

  protected decodeRecursive(value: Java.Wrapper, entrySettings: DecoderSettings): DecodedValue {
    const values: Record<string, unknown> = {};
    const maxItems = this.settings.maxItems;

    const hasMore = inLocalFrame(() =>
      visitElements(keySet.call(value.$h), maxItems, (key) =>
        addEntry(values, key.isNull() ? "null" : readJavaString(key, Infinity), this.decodeEntry(get.call(value.$h, key), entrySettings)),
      ),
    );
    if (hasMore) addEntry(values, "...", `[truncated at ${maxItems}]`);

    return {
      type: this.type,
      value: values,
    };
  }

  private decodeEntry(entry: NativePointer, settings: DecoderSettings): DecodedValue {
    if (entry.isNull()) return { type: "null", value: null };
    const className = this.runtimeClassName.of(entry);
    if (className === JAVA_STRING) return { type: className, value: javaTextOf(entry, className, settings.maxLength) };
    if (className.startsWith("[")) return { type: className, value: this.decodeArray(entry, className, settings) };
    const boxedType = BOXED_TYPES[className];
    if (boxedType) {
      const decoded = JavaDecoderResolver.resolveDecoder({ type: boxedType.type, settings }).decode(boxedType.unbox(entry) as Java.Wrapper);
      return { type: decoded.type, value: decoded.value };
    }
    const { type, value } = new ReferenceTypeDecoder({ type: className, settings }).decode(wrapReference(entry, className));
    return { type, value };
  }

  private decodeArray(array: NativePointer, className: string, settings: DecoderSettings): unknown {
    const marker = expansionLimit(settings);
    if (marker !== null) return marker;
    const { maxItems, maxLength, byteFormat } = settings;
    if (className === "[B") return formatJavaBytes(wrapReference(array, className), maxLength, byteFormat);

    const length = arrayLength(array);
    const count = Math.min(length, maxItems);
    let items: unknown[] = [];
    if (className.length === 2) {
      items = decodePrimitiveArray(wrapReference(array, className), className, count);
    } else {
      const elementSettings = childSettings(settings);
      visitArray(array, 0, count, (element) => items.push(this.decodeEntry(element, elementSettings).value));
    }
    if (length > count) items.push(`[truncated at ${maxItems}]`);
    return items;
  }
}
