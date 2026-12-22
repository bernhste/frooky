import type Java from "frida-java-bridge";
import { RecursiveDecoder } from "../../../../shared/decoders/recursiveDecoder";
import type { DecoderSettings } from "../../../../shared/frookySettings";
import type { DecodedValue } from "../../../../shared/decoders/decodedValue";
import { visitElements } from "../../../jni";
import { ElementDecoder } from "../../utils/javaReferences";
import { logger } from "../../../../shared/logger";
import { logTypeName, logTypeNames } from "../../../../shared/logTypeName";

export class IterableDecoder extends RecursiveDecoder<Java.Wrapper> {
  readonly decoderName = "IterableDecoder";
  override readonly description = "Decodes any `java.lang.Iterable` (List, Set, ...) by iterating its elements, up to `maxItems` elements.";

  protected decodeRecursive(value: Java.Wrapper, childSettings: DecoderSettings): DecodedValue {
    const values: unknown[] = [];
    const maxItems = this.settings.maxItems;
    const elements = new ElementDecoder(childSettings);

    if (visitElements(value.$h, maxItems, (element) => values.push(elements.decode(element)))) {
      values.push(`[truncated at ${maxItems}]`);
    }

    if (logger.isEnabled("debug")) {
      const { classNames, cacheHits } = elements;
      logger.debug(
        `Decoded elements of ${logTypeName(this.type)}: element decoder cache ${classNames.length} miss(es) (${logTypeNames(classNames)}), ${cacheHits} hit(s)`,
      );
    }

    return {
      type: this.type,
      name: this.name,
      value: values,
    };
  }
}
