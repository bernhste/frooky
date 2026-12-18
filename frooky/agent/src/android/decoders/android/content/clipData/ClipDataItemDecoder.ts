import Java from "frida-java-bridge";
import { RecursiveDecoder } from "../../../../../shared/decoders/recursiveDecoder";
import { DecoderSettings } from "../../../../../shared/frookySettings";
import { DecodedValue } from "../../../../../shared/decoders/decodedValue";
import { truncateString } from "../../../../../shared/utils";
import { IntentDecoder } from "../IntentDecoder";

export class ClipDataItemDecoder extends RecursiveDecoder<Java.Wrapper> {
  readonly decoderName = "ClipDataItemDecoder";
  readonly description = "Decodes a `ClipData.Item`: its text, HTML text, URI and Intent.";

  protected decodeRecursive(value: Java.Wrapper, childSettings: DecoderSettings): DecodedValue {
    const htmlText = value.getHtmlText();
    const text = value.getText();
    const uri = value.getUri();

    const intentValue = value.getIntent();
    const intent =
      intentValue != null ? new IntentDecoder({ type: "android.content.Intent", settings: childSettings }).decode(intentValue).value : null;

    return {
      type: "android.content.ClipData.Item",
      value: {
        htmlText: htmlText != null ? truncateString(htmlText.toString(), this.settings.maxLength) : null,
        text: text != null ? truncateString(text.toString(), this.settings.maxLength) : null,
        uri: uri != null ? uri.toString() : null,
        intent,
      },
    };
  }
}
