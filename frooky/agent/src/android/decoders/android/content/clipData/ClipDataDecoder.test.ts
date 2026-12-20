import Java from "frida-java-bridge";
import { DecodedValue } from "../../../../../shared/decoders/decodedValue";
import { MAX_DEPTH_MARKER } from "../../../../../shared/decoders/recursiveDecoder";
import { DEFAULT_DECODER_SETTINGS } from "../../../../../shared/defaultValues";
import { ClipDataDecoder } from "./ClipDataDecoder";

describe("ClipDataDecoder", () => {
  const ClipData = Java.use("android.content.ClipData");
  const ClipDataItem = Java.use("android.content.ClipData$Item");
  const Intent = Java.use("android.content.Intent");
  const decoder = new ClipDataDecoder({
    type: "android.content.ClipData",
    settings: DEFAULT_DECODER_SETTINGS,
  });

  // ClipData's factory methods and Item's ctor take CharSequence params. Plain JS strings can't be
  // marshalled into an interface-typed parameter, so wrap them as real java.lang.String instances.
  const JavaString = Java.use("java.lang.String");
  const charSeq = (value: string): Java.Wrapper => JavaString.$new(value);
  const newPlainText = (label: string, text: string): Java.Wrapper => ClipData.newPlainText(charSeq(label), charSeq(text));
  const newIntentClip = (label: string, intent: Java.Wrapper): Java.Wrapper => ClipData.newIntent(charSeq(label), intent);
  const newTextItem = (text: string): Java.Wrapper => ClipDataItem.$new(charSeq(text));

  it("should decode the description's label and mime types", () => {
    const clip = newPlainText("my label", "hello world");

    const result = decoder.decode(clip);

    expect(result.value.description).toEqual({ label: "my label", mimeTypes: ["text/plain"] });
  });

  it("should decode a single item without double-wrapping it", () => {
    const clip = newPlainText("label", "hello world");

    const result = decoder.decode(clip);

    expect(result.value.itemCount).toBe(1);
    expect(result.value.items).toEqual([
      {
        type: "android.content.ClipData.Item",
        value: { htmlText: null, text: "hello world", uri: null, intent: null },
      },
    ]);
  });

  it("should decode a clip that a method takes as an Object", () => {
    const clip = Java.cast(newPlainText("label", "hello world"), Java.use("java.lang.Object"));

    expect(decoder.decode(clip).value.items[0].value.text).toBe("hello world");
  });

  it("should decode every item added to the clip", () => {
    const clip = newPlainText("label", "first");
    clip.addItem(newTextItem("second"));

    const result = decoder.decode(clip);

    expect(result.value.itemCount).toBe(2);
    expect(result.value.items).toEqual([
      { type: "android.content.ClipData.Item", value: { htmlText: null, text: "first", uri: null, intent: null } },
      { type: "android.content.ClipData.Item", value: { htmlText: null, text: "second", uri: null, intent: null } },
    ]);
  });

  it("should decode a clip carrying an Intent item", () => {
    const clip = newIntentClip("label", Intent.$new("android.intent.action.VIEW"));

    const result = decoder.decode(clip);

    const properties = result.value.items[0].value.intent as DecodedValue[];
    const findProperty = (name: string): DecodedValue | undefined => properties.find((p) => p.name === name);

    expect(findProperty("action")).toEqual({ type: "java.lang.String", name: "action", value: "android.intent.action.VIEW" });
    expect(findProperty("data")).toEqual({ type: "android.net.Uri", name: "data", value: null });
    expect(findProperty("type")).toEqual({ type: "java.lang.String", name: "type", value: null });
    expect(findProperty("package")).toEqual({ type: "java.lang.String", name: "package", value: null });
    expect(findProperty("component")).toEqual({ type: "android.content.ComponentName", name: "component", value: null });
    expect(findProperty("categories")).toEqual({ type: "java.util.Set", name: "categories", value: null });
    expect(findProperty("extras")).toEqual({ type: "android.os.Bundle", name: "extras", value: null });
    expect(findProperty("flags")).toEqual({ type: "int", name: "flags", value: [] });
  });

  it("should truncate the items at maxItems and append a truncation marker", () => {
    const clip = newPlainText("label", "first");
    clip.addItem(newTextItem("second"));

    const limitedDecoder = new ClipDataDecoder({ type: "android.content.ClipData", settings: { ...DEFAULT_DECODER_SETTINGS, maxItems: 1 } });
    const result = limitedDecoder.decode(clip);

    expect(result.value.itemCount).toBe(2);
    expect(result.value.items).toEqual([
      { type: "android.content.ClipData.Item", value: { htmlText: null, text: "first", uri: null, intent: null } },
      { type: "java.lang.String", value: "[truncated at 1]" },
    ]);
  });

  it("should cut the text of an item at maxLength", () => {
    const limitedDecoder = new ClipDataDecoder({ type: "android.content.ClipData", settings: { ...DEFAULT_DECODER_SETTINGS, maxLength: 3 } });

    expect(limitedDecoder.decode(newPlainText("label", "abcdef")).value.items[0].value.text).toBe("abc...");
  });

  it("should replace an item's Intent with a max depth marker once maxDepth is used up", () => {
    const clip = newIntentClip("label", Intent.$new("android.intent.action.VIEW"));

    const limitedDecoder = new ClipDataDecoder({ type: "android.content.ClipData", settings: { ...DEFAULT_DECODER_SETTINGS, maxDepth: 2 } });
    const result = limitedDecoder.decode(clip);

    expect(result.value.items[0].value.intent).toBe(MAX_DEPTH_MARKER);
  });
});

export {};
