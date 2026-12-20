import Java from "frida-java-bridge";
import { DEFAULT_DECODER_SETTINGS } from "../../../../shared/defaultValues";
import { ContentValuesDecoder } from "./ContentValuesDecoder";

describe("ContentValuesDecoder", () => {
  const ContentValues = Java.use("android.content.ContentValues");
  const decoder = new ContentValuesDecoder({ type: "android.content.ContentValues", settings: DEFAULT_DECODER_SETTINGS });

  it("should decode every key/value pair to its string representation", () => {
    const values = ContentValues.$new();
    values.put("name", "Alice");
    values.put("city", "Zurich");

    const result = decoder.decode(values);

    expect(result).toEqual({
      type: "android.content.ContentValues",
      value: { name: "Alice", city: "Zurich" },
    });
  });

  it("should decode byte[] columns according to byteFormat", () => {
    const values = ContentValues.$new();
    values.put("text", Java.array("byte", [0x6f, 0x6b]));
    values.put("blob", Java.array("byte", [0x00, 0x01]));
    const hexDecoder = new ContentValuesDecoder({
      type: "android.content.ContentValues",
      settings: { ...DEFAULT_DECODER_SETTINGS, byteFormat: "hex" },
    });

    expect(decoder.decode(values).value).toEqual({ text: "ok", blob: "0x0001" });
    expect(hexDecoder.decode(values).value).toEqual({ text: "0x6f6b", blob: "0x0001" });
  });

  it("decodes a value that is declared as java.lang.Object", () => {
    const values = ContentValues.$new();
    values.put("name", "Alice");

    expect(decoder.decode(Java.cast(values, Java.use("java.lang.Object"))).value).toEqual({ name: "Alice" });
  });

  it("should decode a null value without throwing", () => {
    const values = ContentValues.$new();
    values.putNull("key");

    const result = decoder.decode(values);

    expect(result).toEqual({ type: "android.content.ContentValues", value: { key: null } });
  });

  it("should decode an empty ContentValues to an empty object", () => {
    const values = ContentValues.$new();

    const result = decoder.decode(values);

    expect(result).toEqual({ type: "android.content.ContentValues", value: {} });
  });

  it("should truncate at maxItems and add a truncation marker key", () => {
    const values = ContentValues.$new();
    values.put("a", "1");
    values.put("b", "2");
    values.put("c", "3");

    const limitedDecoder = new ContentValuesDecoder({
      type: "android.content.ContentValues",
      settings: { ...DEFAULT_DECODER_SETTINGS, maxItems: 2 },
    });
    const result = limitedDecoder.decode(values).value as Record<string, unknown>;

    expect(Object.keys(result)).toHaveLength(3);
    expect(result["..."]).toBe("[truncated at 2]");
  });

  it("should cut each text and byte[] at maxLength", () => {
    const values = ContentValues.$new();
    values.put("text", "abcdef");
    values.put("blob", Java.array("byte", [1, 2, 3, 4]));

    const limitedDecoder = new ContentValuesDecoder({
      type: "android.content.ContentValues",
      settings: { ...DEFAULT_DECODER_SETTINGS, maxLength: 3 },
    });

    expect(limitedDecoder.decode(values).value).toEqual({ text: "abc...", blob: "0x010203..." });
  });
});

export {};
