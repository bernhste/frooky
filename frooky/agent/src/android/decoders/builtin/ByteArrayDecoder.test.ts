import Java from "frida-java-bridge";
import { DEFAULT_DECODER_SETTINGS } from "../../../shared/defaultValues";
import type { DecoderSettings } from "../../../shared/frookySettings";
import { ByteArrayDecoder } from "./ByteArrayDecoder";

const makeDecoder = (settings: Partial<DecoderSettings> = {}, name?: string) =>
  new ByteArrayDecoder({ type: "[B", name, settings: { ...DEFAULT_DECODER_SETTINGS, ...settings } });

describe("ByteArrayDecoder", () => {
  it("decodes printable UTF-8 bytes as text and binary bytes as hex in auto mode", () => {
    const text = Java.array("byte", [0x66, 0x72, 0x6f, 0x6f, 0x6b, 0x79]);
    const binary = Java.array("byte", [0x00, -1, 0x41]);
    const empty = Java.array("byte", []);

    expect(makeDecoder({}, "payload").decode(text as unknown as Java.Wrapper)).toEqual({ type: "[B", name: "payload", value: "frooky" });
    expect(makeDecoder().decode(binary as unknown as Java.Wrapper).value).toBe("0x00ff41");
    expect(makeDecoder().decode(empty as unknown as Java.Wrapper).value).toBe("");
    expect(makeDecoder().decode(null as unknown as Java.Wrapper).value).toBeNull();
  });

  it("forces hex with byteFormat: hex, including 0x for an empty array", () => {
    const text = Java.array("byte", [0x66, 0x72, 0x6f]);
    const empty = Java.array("byte", []);

    expect(makeDecoder({ byteFormat: "hex" }).decode(text as unknown as Java.Wrapper).value).toBe("0x66726f");
    expect(makeDecoder({ byteFormat: "hex" }).decode(empty as unknown as Java.Wrapper).value).toBe("0x");
  });

  it("forces text with byteFormat: string, replacing non-printable bytes with dots", () => {
    const embedded = Java.array("byte", [0x00, 0x4b, 0x45, 0x59, -1]);

    expect(makeDecoder({ byteFormat: "string" }).decode(embedded as unknown as Java.Wrapper).value).toBe(".KEY.");
  });

  it("supports offset, length and maxLength truncation", () => {
    const slice = Java.array("byte", [0x2d, 0x68, 0x69, 0x2d]);
    const utf8 = Java.array("byte", [0x61, -61, -68]); // "aü"

    expect(makeDecoder().decode(slice as unknown as Java.Wrapper, { offset: 1, length: 2 }).value).toBe("hi");
    expect(makeDecoder({ maxLength: 2 }).decode(utf8 as unknown as Java.Wrapper).value).toBe("a...");
    expect(makeDecoder().decode(slice as unknown as Java.Wrapper, { length: -1 }).value).toBeNull();
  });
});
