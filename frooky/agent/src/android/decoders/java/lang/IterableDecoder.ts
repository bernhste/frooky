import Java from "frida-java-bridge";
import { Decoder } from "../../../../shared/decoders/baseDecoder";
import { RecursiveDecoder } from "../../../../shared/decoders/recursiveDecoder";
import { DecoderSettings } from "../../../../shared/frookySettings";
import { DecodedValue } from "../../../../shared/decoders/decodedValue";
import { JavaDecoderResolver } from "../../javaDecoderResolver";
import { useJavaClass } from "../../utils/javaValues";
import { logger } from "../../../../shared/logger";
import { logTypeName, logTypeNames } from "../../../../shared/logTypeName";

export class IterableDecoder extends RecursiveDecoder<Java.Wrapper> {
  readonly decoderName = "IterableDecoder";
  readonly description = "Decodes any `java.lang.Iterable` (List, Set, ...) by iterating its elements, up to `maxItems` elements.";

  protected decodeRecursive(value: Java.Wrapper, childSettings: DecoderSettings): DecodedValue {
    const values: unknown[] = [];
    const iterator: Java.Wrapper = Java.cast(value, useJavaClass("java.lang.Iterable")).iterator();
    const maxItems = this.settings.maxItems;

    const decoderCache = new Map<string, Decoder<Java.Wrapper>>();

    let count = 0;
    let cacheHits = 0;
    while (iterator.hasNext() && count < maxItems) {
      const element = iterator.next();
      if (element === null) {
        values.push({ type: "null", value: null });
        count++;
        continue;
      }
      const className = element.$className;

      let elementDecoder = decoderCache.get(className);
      if (elementDecoder) {
        cacheHits++;
      } else {
        elementDecoder = JavaDecoderResolver.resolveDecoder({
          type: className,
          settings: childSettings,
        });
        decoderCache.set(className, elementDecoder);
      }

      values.push(elementDecoder.decode(element));
      count++;
    }

    if (logger.isEnabled("debug")) {
      logger.debug(
        `Decoded ${count} element(s) of ${logTypeName(this.type)}: element decoder cache ${decoderCache.size} miss(es) (${logTypeNames([...decoderCache.keys()])}), ${cacheHits} hit(s)`,
      );
    }

    if (iterator.hasNext()) {
      values.push(`[truncated at ${maxItems}]`);
    }

    return {
      type: this.type,
      name: this.name,
      value: values,
    };
  }
}
