import { bytesAsHex } from "./decoders/utils/javaReferences";
import { javaReference } from "./javaReference";
import { readJavaString } from "./jni";

describe("javaReference()", () => {
  it("refers to a new Java string or byte array", () => {
    expect(readJavaString(javaReference("Grüezi 📱"), Infinity)).toBe("Grüezi 📱");
    expect(bytesAsHex(javaReference(new Uint8Array([0, 127, 255])), Infinity)).toBe("0x007fff");
    expect(bytesAsHex(javaReference(new Uint8Array(0)), Infinity)).toBe("0x");
  });
});
