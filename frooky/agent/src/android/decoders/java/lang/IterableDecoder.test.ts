import Java from "frida-java-bridge";
import type { DecodedValue } from "../../../../shared/decoders/decodedValue";
import { decodeWithItemBudget, MAX_ITEMS_PER_VALUE_MARKER, MAX_DEPTH_MARKER } from "../../../../shared/decoders/recursiveDecoder";
import { DEFAULT_DECODER_SETTINGS } from "../../../../shared/defaultValues";
import { JavaDecoderResolver } from "../../javaDecoderResolver";
import { IterableDecoder } from "./IterableDecoder";

describe("IterableDecoder", () => {
  describe("decode()", () => {
    it("should decode each element of a java.util.List", () => {
      const ArrayList = Java.use("java.util.ArrayList");
      const list = ArrayList.$new();
      list.add("a");
      list.add("b");

      const decoder = new IterableDecoder({ type: "java.util.List", settings: DEFAULT_DECODER_SETTINGS });
      const result = decoder.decode(list);

      expect(result).toEqual({
        type: "java.util.List",
        value: [
          { type: "java.lang.String", value: "a" },
          { type: "java.lang.String", value: "b" },
        ],
      });
    });

    it("should name the list, not its elements", () => {
      const list = Java.use("java.util.ArrayList").$new();
      list.add("a");
      list.add(null);
      list.add(Java.use("java.util.ArrayList").$new());

      const result = new IterableDecoder({ type: "java.util.List", name: "letters", settings: DEFAULT_DECODER_SETTINGS }).decode(list);

      expect(result.name).toBe("letters");
      expect(JSON.stringify(result).match(/"name"/g)).toHaveLength(1);
    });

    it("should return an empty array for an empty iterable", () => {
      const ArrayList = Java.use("java.util.ArrayList");
      const list = ArrayList.$new();

      const decoder = new IterableDecoder({ type: "java.util.List", settings: DEFAULT_DECODER_SETTINGS });
      const result = decoder.decode(list);

      expect(result).toEqual({ type: "java.util.List", value: [] });
    });

    it("should resolve the decoder per element runtime class", () => {
      const ArrayList = Java.use("java.util.ArrayList");
      const list = ArrayList.$new();
      list.add("a");

      const objectElement = Java.use("java.lang.Object").$new();
      list.add(objectElement);

      const decoder = new IterableDecoder({ type: "java.util.List", settings: DEFAULT_DECODER_SETTINGS });
      const result = decoder.decode(list);

      // the second element is a java.lang.Object, not a java.lang.String like the first one
      const values = result.value as DecodedValue[];
      expect(values[0]).toEqual({ type: "java.lang.String", value: "a" });
      expect(values[1].type).toBe("java.lang.Object");
      expect(values[1].value).toBe(objectElement.toString());
    });

    it("should resolve the decoder only once for elements sharing the same runtime class (decoderCache)", () => {
      const ArrayList = Java.use("java.util.ArrayList");
      const list = ArrayList.$new();
      list.add("a");
      list.add("b");
      list.add("c");

      const resolveDecoderSpy = spyOn(JavaDecoderResolver, "resolveDecoder");

      const decoder = new IterableDecoder({ type: "java.util.List", settings: DEFAULT_DECODER_SETTINGS });
      decoder.decode(list);

      expect(resolveDecoderSpy).toHaveBeenCalledTimes(1);
      resolveDecoderSpy.mockRestore();
    });

    it("should resolve a new decoder once per distinct runtime class, not once per element (decoderCache)", () => {
      const ArrayList = Java.use("java.util.ArrayList");
      const list = ArrayList.$new();
      list.add("a");
      list.add(Java.use("java.lang.Object").$new());
      list.add("b"); // same class as the first element - must not trigger another resolve

      const resolveDecoderSpy = spyOn(JavaDecoderResolver, "resolveDecoder");

      const decoder = new IterableDecoder({ type: "java.util.List", settings: DEFAULT_DECODER_SETTINGS });
      decoder.decode(list);

      // one for java.lang.String, one for java.lang.Object (decoded via toString(), no nested resolve)
      expect(resolveDecoderSpy).toHaveBeenCalledTimes(2);
      resolveDecoderSpy.mockRestore();
    });

    it("should truncate at maxItems and append a truncation marker", () => {
      const ArrayList = Java.use("java.util.ArrayList");
      const list = ArrayList.$new();
      list.add("a");
      list.add("b");
      list.add("c");

      const decoder = new IterableDecoder({
        type: "java.util.List",
        settings: { ...DEFAULT_DECODER_SETTINGS, maxItems: 2 },
      });
      const result = decoder.decode(list);

      expect(result).toEqual({
        type: "java.util.List",
        value: [{ type: "java.lang.String", value: "a" }, { type: "java.lang.String", value: "b" }, "[truncated at 2]"],
      });
    });

    it("should limit the elements by maxItems and the text of each by maxLength", () => {
      const list = Java.use("java.util.ArrayList").$new();
      ["first", "second", "third"].forEach((text) => list.add(text));

      const decoder = new IterableDecoder({ type: "java.util.List", settings: { ...DEFAULT_DECODER_SETTINGS, maxItems: 2, maxLength: 3 } });

      expect(decoder.decode(list).value).toEqual([
        { type: "java.lang.String", value: "fir..." },
        { type: "java.lang.String", value: "sec..." },
        "[truncated at 2]",
      ]);
    });

    it("should replace a nested collection with a max depth marker once maxDepth is used up", () => {
      const ArrayList = Java.use("java.util.ArrayList");
      const inner = ArrayList.$new();
      inner.add("a");
      const outer = ArrayList.$new();
      outer.add(inner);

      const decoder = new IterableDecoder({ type: "java.util.List", settings: { ...DEFAULT_DECODER_SETTINGS, maxDepth: 1 } });
      const result = decoder.decode(outer);

      expect(result).toEqual({
        type: "java.util.List",
        value: [{ type: "java.util.ArrayList", value: MAX_DEPTH_MARKER }],
      });
    });

    it("should decode a nested collection when maxDepth allows it", () => {
      const ArrayList = Java.use("java.util.ArrayList");
      const inner = ArrayList.$new();
      inner.add("a");
      const outer = ArrayList.$new();
      outer.add(inner);

      const decoder = new IterableDecoder({ type: "java.util.List", settings: { ...DEFAULT_DECODER_SETTINGS, maxDepth: 2 } });
      const result = decoder.decode(outer);
      expect(result).toEqual({
        type: "java.util.List",
        value: [{ type: "java.util.ArrayList", value: [{ type: "java.lang.String", value: "a" }] }],
      });
    });

    it("should decode null elements as null without throwing", () => {
      const ArrayList = Java.use("java.util.ArrayList");
      const list = ArrayList.$new();
      list.add(null);

      const decoder = new IterableDecoder({ type: "java.util.List", settings: DEFAULT_DECODER_SETTINGS });
      const result = decoder.decode(list);

      expect(result).toEqual({
        type: "java.util.List",
        value: [{ type: "null", value: null }],
      });
    });

    it("should stop expanding a list that holds itself once the value's items are used up", () => {
      const list = Java.use("java.util.ArrayList").$new();
      for (let i = 0; i < DEFAULT_DECODER_SETTINGS.maxItems; i++) list.add(list);
      const decoder = new IterableDecoder({ type: "java.util.List", settings: DEFAULT_DECODER_SETTINGS });

      const start = Date.now();
      const json = JSON.stringify(decodeWithItemBudget(decoder, list));
      const milliseconds = Date.now() - start;
      console.log(`decoded a list that holds itself ${DEFAULT_DECODER_SETTINGS.maxItems} times in ${milliseconds} ms`);

      expect(json).toContain(MAX_ITEMS_PER_VALUE_MARKER);
      expect(milliseconds).toBeLessThan(10_000);
    });
  });
});
