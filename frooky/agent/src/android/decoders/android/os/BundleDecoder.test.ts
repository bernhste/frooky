import Java from "frida-java-bridge";
import { MAX_DEPTH_MARKER } from "../../../../shared/decoders/recursiveDecoder";
import { DEFAULT_DECODER_SETTINGS } from "../../../../shared/defaultValues";
import { DecodedValue } from "../../../../shared/decoders/decodedValue";
import { ReferenceTypeDecoder } from "../../builtin/ReferenceTypeDecoder";
import { BundleDecoder } from "./BundleDecoder";

let appSerializableClass: Java.Wrapper | undefined;
// A Serializable of an app, registered through the ClassFactory of another class loader, so Java.use() doesn't know
// the class, like a class of a dex the app loads itself
function appSerializable(): Java.Wrapper {
  if (!appSerializableClass) {
    const factory = Java.ClassFactory.get(Java.use("java.lang.ClassLoader").getSystemClassLoader());
    const packageName: string = Java.use("android.app.ActivityThread").currentPackageName();
    factory.cacheDir = `/data/data/${packageName}/cache`;
    appSerializableClass = factory.registerClass({
      name: "frooky.test.AppSerializable",
      implements: [Java.use("java.io.Serializable")],
      methods: { toString: { returnType: "java.lang.String", argumentTypes: [], implementation: () => "AppSerializable(id=7)" } },
    });
  }
  return appSerializableClass.$new();
}

describe("BundleDecoder", () => {
  const Bundle = Java.use("android.os.Bundle");
  const decoder = new BundleDecoder({
    type: "android.os.Bundle",
    settings: DEFAULT_DECODER_SETTINGS,
  });

  function decodeSingleEntry(bundle: Java.Wrapper, key = "key"): DecodedValue {
    const result = decoder.decode(bundle).value as Record<string, DecodedValue>;
    return result[key];
  }

  it("should decode a String extra", () => {
    const bundle = Bundle.$new();
    bundle.putString("key", "hello world");

    expect(decodeSingleEntry(bundle)).toEqual({ type: "java.lang.String", value: "hello world" });
  });

  it("should decode an int extra as a real number, not a stringified boxed value", () => {
    const bundle = Bundle.$new();
    bundle.putInt("key", 42);

    expect(decodeSingleEntry(bundle)).toEqual({ type: "int", value: 42 });
  });

  it("should decode a false boolean extra", () => {
    const bundle = Bundle.$new();
    bundle.putBoolean("key", false);

    expect(decodeSingleEntry(bundle)).toEqual({ type: "boolean", value: false });
  });

  it("should decode a zero int extra", () => {
    const bundle = Bundle.$new();
    bundle.putInt("key", 0);

    expect(decodeSingleEntry(bundle)).toEqual({ type: "int", value: 0 });
  });

  it("should decode a long extra as a decimal string to avoid precision loss", () => {
    const bundle = Bundle.$new();
    const maxLong = Java.use("java.lang.Long").$new("9223372036854775807").longValue();
    bundle.putLong("key", maxLong);

    expect(decodeSingleEntry(bundle)).toEqual({ type: "long", value: "9223372036854775807" });
  });

  it("applies a decoder of the settings to the numbers", () => {
    const bundle = Bundle.$new();
    bundle.putInt("flags", 42);
    const decoder = new BundleDecoder({ type: "android.os.Bundle", settings: { ...DEFAULT_DECODER_SETTINGS, decoder: "hex" } });

    expect(decoder.decode(bundle).value).toEqual({ flags: { type: "int", value: "0x2a" } });
  });

  it("should decode an int array extra element by element", () => {
    const bundle = Bundle.$new();
    bundle.putIntArray("key", Java.array("int", [1, 2, 3]));

    expect(decodeSingleEntry(bundle)).toEqual({ type: "[I", value: [1, 2, 3] });
  });

  it("should decode a String array extra", () => {
    const bundle = Bundle.$new();
    bundle.putStringArray("key", Java.array("java.lang.String", ["a", "b"]));

    expect(decodeSingleEntry(bundle)).toEqual({ type: "[Ljava.lang.String;", value: ["a", "b"] });
  });

  it("should decode a byte array extra via the typed getter fast path, respecting byteFormat", () => {
    const bundle = Bundle.$new();
    bundle.putByteArray("text", Java.array("byte", [0x41, 0x42, 0x43]));
    bundle.putByteArray("binary", Java.array("byte", [0x00, 0x41]));

    expect(decodeSingleEntry(bundle, "text")).toEqual({ type: "[B", value: "ABC" });
    expect(decodeSingleEntry(bundle, "binary")).toEqual({ type: "[B", value: "0x0041" });
    const hexDecoder = new BundleDecoder({ type: "android.os.Bundle", settings: { ...DEFAULT_DECODER_SETTINGS, byteFormat: "hex" } });
    expect((hexDecoder.decode(bundle).value as Record<string, DecodedValue>).text).toEqual({ type: "[B", value: "0x414243" });
  });

  it("should decode a boolean array extra via the typed getter fast path", () => {
    const bundle = Bundle.$new();
    bundle.putBooleanArray("key", Java.array("boolean", [true, false, true]));

    expect(decodeSingleEntry(bundle)).toEqual({ type: "[Z", value: [true, false, true] });
  });

  it("should decode a CharSequence array extra via the generic reflection fallback (no typed getter registered)", () => {
    const bundle = Bundle.$new();
    const JavaString = Java.use("java.lang.String");
    const items = Java.array("java.lang.CharSequence", [JavaString.$new("x"), JavaString.$new("y")]);
    bundle.putCharSequenceArray("key", items);

    expect(decodeSingleEntry(bundle)).toEqual({ type: "[Ljava.lang.CharSequence;", value: ["x", "y"] });
  });

  it("should cut the text of String and String array extras at maxLength", () => {
    const bundle = Bundle.$new();
    bundle.putString("text", "abcdef");
    bundle.putStringArray("array", Java.array("java.lang.String", ["abcdef", "ab"]));

    const limitedDecoder = new BundleDecoder({ type: "android.os.Bundle", settings: { ...DEFAULT_DECODER_SETTINGS, maxLength: 3 } });

    expect(limitedDecoder.decode(bundle).value).toEqual({
      text: { type: "java.lang.String", value: "abc..." },
      array: { type: "[Ljava.lang.String;", value: ["abc...", "ab"] },
    });
  });

  it("should truncate an int array extra at maxItems and append a truncation marker (typed getter path)", () => {
    const bundle = Bundle.$new();
    bundle.putIntArray("key", Java.array("int", [1, 2, 3, 4, 5]));

    const limitedDecoder = new BundleDecoder({
      type: "android.os.Bundle",
      settings: { ...DEFAULT_DECODER_SETTINGS, maxItems: 3 },
    });

    expect((limitedDecoder.decode(bundle).value as Record<string, DecodedValue>).key).toEqual({
      type: "[I",
      value: [1, 2, 3, "[truncated at 3]"],
    });
  });

  it("should truncate a CharSequence array extra at maxItems and append a truncation marker (reflection fallback path)", () => {
    const bundle = Bundle.$new();
    const JavaString = Java.use("java.lang.String");
    const items = Java.array("java.lang.CharSequence", [JavaString.$new("a"), JavaString.$new("b"), JavaString.$new("c")]);
    bundle.putCharSequenceArray("key", items);

    const limitedDecoder = new BundleDecoder({
      type: "android.os.Bundle",
      settings: { ...DEFAULT_DECODER_SETTINGS, maxItems: 2 },
    });

    expect((limitedDecoder.decode(bundle).value as Record<string, DecodedValue>).key).toEqual({
      type: "[Ljava.lang.CharSequence;",
      value: ["a", "b", "[truncated at 2]"],
    });
  });

  it("should decode a null-valued extra without throwing", () => {
    const bundle = Bundle.$new();
    bundle.putString("key", null);

    expect(decodeSingleEntry(bundle)).toEqual({ type: "null", value: null });
  });

  it("should decode every key in the bundle", () => {
    const bundle = Bundle.$new();
    bundle.putString("a", "1");
    bundle.putInt("b", 2);

    const result = decoder.decode(bundle);

    expect(result.type).toBe("android.os.Bundle");
    expect(result.value).toEqual({
      a: { type: "java.lang.String", value: "1" },
      b: { type: "int", value: 2 },
    });
  });

  it("should decode an empty bundle to an empty object", () => {
    const bundle = Bundle.$new();

    const result = decoder.decode(bundle);

    expect(result).toEqual({ type: "android.os.Bundle", value: {} });
  });

  it("should truncate the extras at maxItems and add a truncation marker under '...'", () => {
    const bundle = Bundle.$new();
    bundle.putString("a", "1");
    bundle.putString("b", "2");
    bundle.putString("c", "3");

    const limitedDecoder = new BundleDecoder({ type: "android.os.Bundle", settings: { ...DEFAULT_DECODER_SETTINGS, maxItems: 2 } });
    const values = limitedDecoder.decode(bundle).value as Record<string, unknown>;

    expect(Object.keys(values)).toHaveLength(3);
    expect(values["..."]).toBe("[truncated at 2]");
  });

  it("should replace a nested Bundle and an array extra with a max depth marker once maxDepth is used up", () => {
    const inner = Bundle.$new();
    inner.putString("innerKey", "x");
    const bundle = Bundle.$new();
    bundle.putBundle("nested", inner);
    bundle.putIntArray("array", Java.array("int", [1, 2]));
    bundle.putString("string", "y");

    const limitedDecoder = new BundleDecoder({ type: "android.os.Bundle", settings: { ...DEFAULT_DECODER_SETTINGS, maxDepth: 1 } });
    const values = limitedDecoder.decode(bundle).value as Record<string, DecodedValue>;

    expect(values.nested).toEqual({ type: "android.os.Bundle", value: MAX_DEPTH_MARKER });
    expect(values.array).toEqual({ type: "[I", value: MAX_DEPTH_MARKER });
    expect(values.string).toEqual({ type: "java.lang.String", value: "y" });
  });

  it("decodes a value of a class that only the app's class loader has", () => {
    const bundle = Bundle.$new();
    bundle.putSerializable("item", appSerializable());
    expect(() => Java.use("frooky.test.AppSerializable")).toThrow();

    expect(decodeSingleEntry(bundle, "item")).toEqual({ type: "frooky.test.AppSerializable", value: "AppSerializable(id=7)" });
  });

  it("decodes bundles one after another with the same decoder", () => {
    const first = Bundle.$new();
    first.putString("a", "1");
    const second = Bundle.$new();
    second.putInt("b", 2);
    second.putBundle("nested", first);
    const objectDecoder = new ReferenceTypeDecoder({ type: "java.lang.Object", settings: DEFAULT_DECODER_SETTINGS });

    expect((objectDecoder.decode(first).value as DecodedValue).value).toEqual({ a: { type: "java.lang.String", value: "1" } });
    const entries = (objectDecoder.decode(second).value as DecodedValue).value as Record<string, DecodedValue>;
    expect(entries.b).toEqual({ type: "int", value: 2 });
    expect(entries.nested?.value).toEqual({ a: { type: "java.lang.String", value: "1" } });
  });

  it("decodes a PersistableBundle declared as a supertype", () => {
    const bundle = Java.use("android.os.PersistableBundle").$new();
    bundle.putString("user", "alice");
    bundle.putIntArray("scores", Java.array("int", [1, 2]));
    const decoder = new ReferenceTypeDecoder({ type: "java.lang.Object", settings: DEFAULT_DECODER_SETTINGS });

    const inner = decoder.decode(bundle).value as DecodedValue;

    expect(inner.type).toBe("android.os.PersistableBundle");
    expect(inner.value).toEqual({
      user: { type: "java.lang.String", value: "alice" },
      scores: { type: "[I", value: [1, 2] },
    });
  });
});

export {};
