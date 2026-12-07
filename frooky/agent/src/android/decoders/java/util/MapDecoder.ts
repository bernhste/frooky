import Java from "frida-java-bridge";
import { Decoder } from "../../../../shared/decoders/baseDecoder";
import { RecursiveDecoder } from "../../../../shared/decoders/recursiveDecoder";
import { DecoderSettings } from "../../../../shared/frookySettings";
import { DecodedValue } from "../../../../shared/decoders/decodedValue";
import { addEntry, truncateString } from "../../../../shared/utils";
import { JavaDecoderResolver } from "../../javaDecoderResolver";
import { useJavaClass } from "../../utils/javaValues";

export class MapDecoder extends RecursiveDecoder<Java.Wrapper> {
  readonly decoderName = "MapDecoder";
  readonly description = "Decodes any `java.util.Map` into a key/value object, up to `maxItems` entries.";

  protected decodeRecursive(value: Java.Wrapper, childSettings: DecoderSettings): DecodedValue {
    const map = Java.cast(value, useJavaClass("java.util.Map"));

    const maxItems = this.settings.maxItems;
    const entrySet = map.entrySet();
    const iterator: Java.Wrapper = entrySet.iterator();

    const entries: Record<string, unknown> = {};
    const valDecoderCache = new Map<string, Decoder<Java.Wrapper>>();

    let count = 0;
    while (iterator.hasNext() && count < maxItems) {
      const entry = Java.cast(iterator.next(), useJavaClass("java.util.Map$Entry"));
      const k = entry.getKey();
      const v = entry.getValue();

      // JSON objects only have string keys
      const key = k === null ? "null" : truncateString(String(k), maxItems);

      if (v === null) {
        addEntry(entries, key, { type: "null", value: null });
      } else {
        const vClassName = v.$className;
        let vDecoder = valDecoderCache.get(vClassName);
        if (!vDecoder) {
          vDecoder = JavaDecoderResolver.resolveDecoder({
            type: vClassName,
            settings: childSettings,
          });
          valDecoderCache.set(vClassName, vDecoder);
        }
        addEntry(entries, key, vDecoder.decode(v));
      }

      count++;
    }

    if (iterator.hasNext()) {
      addEntry(entries, "...", `[truncated at ${maxItems}]`);
    }

    return {
      type: this.type,
      name: this.name,
      value: entries,
    };
  }
}
