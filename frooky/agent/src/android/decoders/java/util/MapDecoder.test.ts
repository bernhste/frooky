import Java from "frida-java-bridge";
import { MAX_DEPTH_MARKER } from "../../../../shared/decoders/recursiveDecoder";
import type { DecodedValue } from "../../../../shared/decoders/decodedValue";
import { DEFAULT_DECODER_SETTINGS } from "../../../../shared/defaultValues";
import { MapDecoder } from "./MapDecoder";

describe("MapDecoder", () => {
  describe("decode()", () => {
    it("should decode a java.util.Map into a key/value object", () => {
      const HashMap = Java.use("java.util.HashMap");
      const map = HashMap.$new();
      map.put("a", "1");

      const decoder = new MapDecoder({ type: "java.util.Map", settings: DEFAULT_DECODER_SETTINGS });
      const result = decoder.decode(map);

      expect(result).toEqual({
        type: "java.util.Map",
        value: {
          a: { type: "java.lang.String", value: "1" },
        },
      });
    });

    it("should name the map, not its entries", () => {
      const map = Java.use("java.util.HashMap").$new();
      map.put("Authorization", "Bearer abc");
      map.put("Empty", null);

      const result = new MapDecoder({ type: "java.util.Map", name: "headers", settings: DEFAULT_DECODER_SETTINGS }).decode(map);

      expect(result.name).toBe("headers");
      expect(result.value).toEqual({
        Authorization: { type: "java.lang.String", value: "Bearer abc" },
        Empty: { type: "null", value: null },
      });
    });

    it("should decode an empty map to an empty object", () => {
      const HashMap = Java.use("java.util.HashMap");
      const map = HashMap.$new();

      const decoder = new MapDecoder({ type: "java.util.Map", settings: DEFAULT_DECODER_SETTINGS });
      const result = decoder.decode(map);

      expect(result).toEqual({
        type: "java.util.Map",
        value: {},
      });
    });

    it("should truncate at maxItems and add a truncation marker under '...'", () => {
      const map = Java.use("java.util.HashMap").$new();
      map.put("a", "1");
      map.put("b", "2");
      map.put("c", "3");

      const decoder = new MapDecoder({ type: "java.util.Map", settings: { ...DEFAULT_DECODER_SETTINGS, maxItems: 2 } });
      const result = decoder.decode(map).value as Record<string, unknown>;

      expect(Object.keys(result)).toHaveLength(3);
      expect(result["..."]).toBe("[truncated at 2]");
    });

    it("should cut each key and text at maxLength", () => {
      const map = Java.use("java.util.HashMap").$new();
      map.put("session", "abcdef");

      const decoder = new MapDecoder({ type: "java.util.Map", settings: { ...DEFAULT_DECODER_SETTINGS, maxLength: 3 } });

      expect(decoder.decode(map).value).toEqual({ "ses...": { type: "java.lang.String", value: "abc..." } });
    });

    it("should decode the values one level below the map (maxDepth)", () => {
      const HashMap = Java.use("java.util.HashMap");
      const ArrayList = Java.use("java.util.ArrayList");
      const map = HashMap.$new();
      map.put("a", ArrayList.$new());

      const decoder = new MapDecoder({ type: "java.util.Map", settings: { ...DEFAULT_DECODER_SETTINGS, maxDepth: 1 } });
      const entries = decoder.decode(map).value as Record<string, DecodedValue>;

      expect(entries.a).toEqual({ type: "java.util.ArrayList", value: MAX_DEPTH_MARKER });
    });

    it("should return a max depth marker instead of the map when maxDepth is used up", () => {
      const map = Java.use("java.util.HashMap").$new();
      map.put("a", "1");

      const decoder = new MapDecoder({ type: "java.util.Map", settings: { ...DEFAULT_DECODER_SETTINGS, maxDepth: 0 } });

      expect(decoder.decode(map)).toEqual({ type: "java.util.Map", value: MAX_DEPTH_MARKER });
    });

    it("should keep a `__proto__` key and keys whose text is equal", () => {
      const map = Java.use("java.util.LinkedHashMap").$new();
      map.put("__proto__", "secret");
      map.put(null, "a");
      map.put("null", "b");

      const result = new MapDecoder({ type: "java.util.Map", settings: DEFAULT_DECODER_SETTINGS }).decode(map);

      expect(JSON.stringify(result.value)).toBe(
        '{"__proto__":{"type":"java.lang.String","value":"secret"},"null":{"type":"java.lang.String","value":"a"},"null #2":{"type":"java.lang.String","value":"b"}}',
      );
    });
  });
});
