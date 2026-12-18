import Java from "frida-java-bridge";
import { addEntry, truncateString } from "../../../../shared/utils";
import { RecursiveDecoder } from "../../../../shared/decoders/recursiveDecoder";
import { DecodedValue } from "../../../../shared/decoders/decodedValue";
import { formatJavaBytes } from "../../utils/javaValues";

export class ContentValuesDecoder extends RecursiveDecoder<Java.Wrapper> {
  readonly decoderName = "ContentValuesDecoder";
  readonly description = "Decodes `android.content.ContentValues` into its column/value pairs, up to `maxItems` columns.";

  protected decodeRecursive(value: Java.Wrapper): DecodedValue {
    const result: Record<string, unknown> = {};

    const keys = value.keySet().toArray();
    const { maxItems, maxLength } = this.settings;
    const decodeLen = Math.min(keys.length, maxItems);

    for (let i = 0; i < decodeLen; i++) {
      const key = keys[i].toString();
      const val = value.get(key);
      const formatted =
        val == null
          ? null
          : val.$className === "[B"
            ? formatJavaBytes(value.getAsByteArray(key), maxLength, this.settings.byteFormat)
            : truncateString(val.toString(), maxLength);
      addEntry(result, key, formatted);
    }
    if (keys.length > decodeLen) {
      addEntry(result, "...", `[truncated at ${maxItems}]`);
    }

    return {
      type: "android.content.ContentValues",
      value: result,
    };
  }
}
