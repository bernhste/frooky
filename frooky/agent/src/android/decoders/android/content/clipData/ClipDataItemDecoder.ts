import type Java from "frida-java-bridge";
import { RecursiveDecoder } from "../../../../../shared/decoders/recursiveDecoder";
import type { DecoderSettings } from "../../../../../shared/frookySettings";
import type { DecodedValue } from "../../../../../shared/decoders/decodedValue";
import { truncateString } from "../../../../../shared/utils";
import { inLocalFrame, javaText, JavaMethod } from "../../../../jni";
import { wrapReference } from "../../../utils/javaReferences";
import { IntentDecoder } from "../IntentDecoder";

const ITEM = "android.content.ClipData$Item";
const getHtmlText = new JavaMethod(ITEM, "getHtmlText", "()Ljava/lang/String;");
const getText = new JavaMethod(ITEM, "getText", "()Ljava/lang/CharSequence;");
const getUri = new JavaMethod(ITEM, "getUri", "()Landroid/net/Uri;");
const getIntent = new JavaMethod(ITEM, "getIntent", "()Landroid/content/Intent;");

function textOrNull(object: NativePointer, maxLength: number): string | null {
  return object.isNull() ? null : truncateString(javaText(object, maxLength), maxLength);
}

export class ClipDataItemDecoder extends RecursiveDecoder<Java.Wrapper> {
  readonly decoderName = "ClipDataItemDecoder";
  override readonly description = "Decodes a `ClipData.Item`: its text, HTML text, URI and Intent.";

  protected decodeRecursive(value: Java.Wrapper, childSettings: DecoderSettings): DecodedValue {
    const item: NativePointer = value.$h;
    const { maxLength } = this.settings;
    return inLocalFrame(() => {
      const intent = getIntent.call(item);
      return {
        type: "android.content.ClipData.Item",
        value: {
          htmlText: textOrNull(getHtmlText.call(item), maxLength),
          text: textOrNull(getText.call(item), maxLength),
          uri: textOrNull(getUri.call(item), Infinity),
          intent: intent.isNull()
            ? null
            : new IntentDecoder({ type: "android.content.Intent", settings: childSettings }).decode(wrapReference(intent, "android.content.Intent"))
                .value,
        },
      };
    });
  }
}
