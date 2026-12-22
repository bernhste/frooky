import type Java from "frida-java-bridge";
import { RecursiveDecoder } from "../../../../../shared/decoders/recursiveDecoder";
import type { DecoderSettings } from "../../../../../shared/frookySettings";
import type { DecodedValue } from "../../../../../shared/decoders/decodedValue";
import { inLocalFrame, javaText, JavaMethod } from "../../../../jni";
import { stringOrNull, wrapReference } from "../../../utils/javaReferences";
import { ClipDataItemDecoder } from "./ClipDataItemDecoder";

const CLIP_DATA = "android.content.ClipData";
const getItemCount = new JavaMethod<number>(CLIP_DATA, "getItemCount", "()I", "int32");
const getItemAt = new JavaMethod(CLIP_DATA, "getItemAt", "(I)Landroid/content/ClipData$Item;", "pointer", ["int32"]);
const getDescription = new JavaMethod(CLIP_DATA, "getDescription", "()Landroid/content/ClipDescription;");
const getLabel = new JavaMethod("android.content.ClipDescription", "getLabel", "()Ljava/lang/CharSequence;");
const getMimeTypeCount = new JavaMethod<number>("android.content.ClipDescription", "getMimeTypeCount", "()I", "int32");
const getMimeType = new JavaMethod("android.content.ClipDescription", "getMimeType", "(I)Ljava/lang/String;", "pointer", ["int32"]);

function decodeDescription(description: NativePointer): { label: string | null; mimeTypes: (string | null)[] } {
  const label = getLabel.call(description);
  const mimeTypes = Array.from({ length: getMimeTypeCount.call(description) }, (_, i) => stringOrNull(getMimeType.call(description, i)));
  return { label: label.isNull() ? null : javaText(label, Infinity), mimeTypes };
}

export class ClipDataDecoder extends RecursiveDecoder<Java.Wrapper> {
  readonly decoderName = "ClipDataDecoder";
  override readonly description = "Decodes `android.content.ClipData`: its label, MIME types and items, up to `maxItems` items.";

  protected decodeRecursive(value: Java.Wrapper, childSettings: DecoderSettings): DecodedValue {
    const items: DecodedValue[] = [];

    const clipData: NativePointer = value.$h;
    const itemCount = getItemCount.call(clipData);
    const maxItems = this.settings.maxItems;
    const decodeLen = Math.min(itemCount, maxItems);

    const clipDataItemDecoder = new ClipDataItemDecoder({
      type: "android.content.ClipData.Item",
      settings: childSettings,
    });

    for (let i = 0; i < decodeLen; i++) {
      items.push(inLocalFrame(() => clipDataItemDecoder.decode(wrapReference(getItemAt.call(clipData, i), "android.content.ClipData$Item"))));
    }
    if (itemCount > decodeLen) {
      items.push({ type: "java.lang.String", value: `[truncated at ${maxItems}]` });
    }

    return {
      type: "android.content.ClipData",
      value: {
        description: inLocalFrame(() => decodeDescription(getDescription.call(clipData))),
        itemCount: itemCount,
        items: items,
      },
    };
  }
}
