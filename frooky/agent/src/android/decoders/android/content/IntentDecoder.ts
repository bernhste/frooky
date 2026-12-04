import Java from "frida-java-bridge";
import { RecursiveDecoder } from "../../../../shared/decoders/recursiveDecoder";
import { DecodedValue } from "../../../../shared/decoders/decodedValue";
import { DEFAULT_DECODER_SETTINGS } from "../../../../shared/defaultValues";
import { GetterDecoder } from "../../builtin/GetterDecoder";
import { BitmaskDecoder } from "../../builtin/BitmaskDecoder";
import { useJavaClass } from "../../utils/javaValues";

// The names of the flags depend on no setting, so every IntentDecoder shares this decoder and its FLAG_* constants
let flagsDecoder: BitmaskDecoder | undefined;
function getFlagsDecoder(): BitmaskDecoder {
  return (flagsDecoder ??= new BitmaskDecoder({
    type: "int",
    settings: { ...DEFAULT_DECODER_SETTINGS, decoderOptions: { class: "android.content.Intent", fields: "FLAG_*" } },
  }));
}

// Decodes an Intent's public getters via GetterDecoder, with `flags` decoded to its FLAG_* names.
export class IntentDecoder extends RecursiveDecoder<Java.Wrapper> {
  readonly decoderName = "IntentDecoder";
  readonly description = "Decodes an `android.content.Intent`: its getters (action, data, component, extras, ...) and its flags as `FLAG_*` names.";

  private readonly getterDecoder = new GetterDecoder(
    { type: "android.content.Intent", settings: this.settings },
    { className: "android.content.Intent" },
  );

  protected decodeRecursive(value: Java.Wrapper): DecodedValue {
    // the wrapper can be typed as a supertype (e.g. Object or Parcelable), so cast it to Intent first. The getters are
    // those of Intent, also for a subclass such as LabeledIntent.
    const intent = Java.cast(value, useJavaClass("android.content.Intent"));

    const properties = this.getterDecoder.decode(intent).value as DecodedValue[];

    const flags = properties.find((property) => property.name === "flags");
    if (flags) {
      flags.value = getFlagsDecoder().decode(flags.value as unknown as Java.Wrapper).value;
    }

    return {
      type: "android.content.Intent",
      name: this.name,
      value: properties,
    };
  }
}
