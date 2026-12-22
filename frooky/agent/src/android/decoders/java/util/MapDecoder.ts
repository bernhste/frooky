import type Java from "frida-java-bridge";
import { RecursiveDecoder } from "../../../../shared/decoders/recursiveDecoder";
import type { DecoderSettings } from "../../../../shared/frookySettings";
import type { DecodedValue } from "../../../../shared/decoders/decodedValue";
import { addEntry } from "../../../../shared/utils";
import { inLocalFrame, JavaMethod, RuntimeClassName, visitElements } from "../../../jni";
import { ElementDecoder, javaTextOf } from "../../utils/javaReferences";

const entrySet = new JavaMethod("java.util.Map", "entrySet", "()Ljava/util/Set;");
export const getKey = new JavaMethod("java.util.Map$Entry", "getKey", "()Ljava/lang/Object;");
export const getValue = new JavaMethod("java.util.Map$Entry", "getValue", "()Ljava/lang/Object;");

export class MapDecoder extends RecursiveDecoder<Java.Wrapper> {
  readonly decoderName = "MapDecoder";
  override readonly description = "Decodes any `java.util.Map` into a key/value object, up to `maxItems` entries.";

  protected decodeRecursive(value: Java.Wrapper, childSettings: DecoderSettings): DecodedValue {
    const { maxItems, maxLength } = this.settings;
    const entries: Record<string, unknown> = {};
    const values = new ElementDecoder(childSettings);
    const keyClassName = new RuntimeClassName();

    const hasMore = inLocalFrame(() =>
      visitElements(entrySet.call(value.$h), maxItems, (entry) => {
        const key = getKey.call(entry);
        const keyText = key.isNull() ? "null" : javaTextOf(key, keyClassName.of(key), maxLength);
        addEntry(entries, keyText, values.decode(getValue.call(entry)));
      }),
    );
    if (hasMore) addEntry(entries, "...", `[truncated at ${maxItems}]`);

    return {
      type: this.type,
      name: this.name,
      value: entries,
    };
  }
}
