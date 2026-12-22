import type Java from "frida-java-bridge";
import { addEntry } from "../../../../shared/utils";
import { RecursiveDecoder } from "../../../../shared/decoders/recursiveDecoder";
import type { DecodedValue } from "../../../../shared/decoders/decodedValue";
import { inLocalFrame, JavaMethod, readJavaString, RuntimeClassName, visitElements } from "../../../jni";
import { javaTextOf, wrapReference } from "../../utils/javaReferences";
import { formatJavaBytes } from "../../utils/javaValues";

const keySet = new JavaMethod("android.content.ContentValues", "keySet", "()Ljava/util/Set;");
const get = new JavaMethod("android.content.ContentValues", "get", "(Ljava/lang/String;)Ljava/lang/Object;");

export class ContentValuesDecoder extends RecursiveDecoder<Java.Wrapper> {
  readonly decoderName = "ContentValuesDecoder";
  override readonly description = "Decodes `android.content.ContentValues` into its column/value pairs, up to `maxItems` columns.";

  protected decodeRecursive(value: Java.Wrapper): DecodedValue {
    const result: Record<string, unknown> = {};
    const { maxItems, maxLength, byteFormat } = this.settings;
    const runtimeClassName = new RuntimeClassName();

    const hasMore = inLocalFrame(() =>
      visitElements(keySet.call(value.$h), maxItems, (key) => {
        const column = get.call(value.$h, key);
        const className = column.isNull() ? "null" : runtimeClassName.of(column);
        let decoded: string | null = null;
        if (className === "[B") decoded = formatJavaBytes(wrapReference(column, className), maxLength, byteFormat);
        else if (className !== "null") decoded = javaTextOf(column, className, maxLength);
        addEntry(result, key.isNull() ? "null" : readJavaString(key, Infinity), decoded);
      }),
    );
    if (hasMore) addEntry(result, "...", `[truncated at ${maxItems}]`);

    return {
      type: "android.content.ContentValues",
      value: result,
    };
  }
}
