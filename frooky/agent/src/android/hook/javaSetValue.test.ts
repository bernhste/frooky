import Java from "frida-java-bridge";
import { javaSetValue } from "./javaSetValue";
import { SetNotSupported } from "../../shared/hook/setValue";

function typeOf(className: string, method: string, ...overload: string[]): { returnType: Java.Type; argumentTypes: Java.Type[] } {
  const wrapper = Java.use(className) as unknown as Record<string, { overload: (...args: string[]) => Java.Method }>;
  const resolved = wrapper[method].overload(...overload);
  return { returnType: resolved.returnType, argumentTypes: resolved.argumentTypes };
}

// A type that only names the VM signature, for array types that no convenient method of the platform returns.
function vmType(name: string): Java.Type {
  return { name, isCompatible: () => true } as unknown as Java.Type;
}

describe("javaSetValue()", () => {
  const intType = typeOf("java.lang.Integer", "parseInt", "java.lang.String").returnType;
  const stringType = typeOf("java.lang.Integer", "parseInt", "java.lang.String").argumentTypes[0];
  const booleanType = typeOf("java.lang.Boolean", "parseBoolean", "java.lang.String").returnType;
  const doubleType = typeOf("java.lang.Double", "parseDouble", "java.lang.String").returnType;
  const byteArrayType = typeOf("java.lang.String", "getBytes").returnType;
  const stringArrayType = typeOf("java.lang.String", "split", "java.lang.String").returnType;

  it("sets an int", () => {
    expect(javaSetValue(intType, 42)).toBe(42);
    expect(javaSetValue(intType, -1)).toBe(-1);
  });

  it("rejects an int that isn't a whole number in range", () => {
    expect(() => javaSetValue(intType, 1.5)).toThrow("needs a whole number");
    expect(() => javaSetValue(intType, 2147483648)).toThrow("out of the range");
    expect(() => javaSetValue(intType, "42")).toThrow("needs a number");
  });

  it("sets a boolean", () => {
    expect(javaSetValue(booleanType, false)).toBe(false);
    expect(() => javaSetValue(booleanType, 0)).toThrow("needs true or false");
  });

  it("sets a double", () => {
    expect(javaSetValue(doubleType, 0.5)).toBe(0.5);
    expect(javaSetValue(doubleType, 2)).toBe(2);
  });

  it("sets a string", () => {
    expect(String(javaSetValue(stringType, "patched"))).toBe("patched");
    expect(() => javaSetValue(stringType, 7)).toThrow("needs a string");
  });

  it("sets null for an object, but not for a primitive", () => {
    expect(javaSetValue(stringType, null)).toBeNull();
    expect(() => javaSetValue(intType, null)).toThrow("can't be null");
  });

  it("sets a byte array from hex", () => {
    const bytes = javaSetValue(byteArrayType, { hex: "00112233" }) as number[];
    expect(Array.from(bytes)).toEqual([0, 17, 34, 51]);
  });

  it("sets a byte array from base64, with signed bytes", () => {
    const bytes = javaSetValue(byteArrayType, { base64: "AAHq" }) as number[];
    expect(Array.from(bytes)).toEqual([0, 1, -22]);
  });

  it("accepts hex with a 0x or x prefix", () => {
    expect(Array.from(javaSetValue(byteArrayType, { hex: "0x0f23" }) as number[])).toEqual([15, 35]);
    expect(Array.from(javaSetValue(byteArrayType, { hex: "x0234" }) as number[])).toEqual([2, 52]);
  });

  it("rejects hex that isn't whole bytes", () => {
    expect(() => javaSetValue(byteArrayType, { hex: "001" })).toThrow("odd number of digits");
    expect(() => javaSetValue(byteArrayType, { hex: "00zz" })).toThrow("isn't a hex digit");
  });

  it("sets a byte array from a list", () => {
    const bytes = javaSetValue(byteArrayType, [1, -2, 3]) as number[];
    expect(Array.from(bytes)).toEqual([1, -2, 3]);
  });

  it("sets an int array", () => {
    const values = javaSetValue(vmType("[I"), [1, 2, 3]) as number[];
    expect(Array.from(values)).toEqual([1, 2, 3]);
  });

  it("sets a string array", () => {
    const values = javaSetValue(stringArrayType, ["a", "b"]) as string[];
    expect(Array.from(values, String)).toEqual(["a", "b"]);
  });

  it("sets a nested int array", () => {
    const values = javaSetValue(vmType("[[I"), [[1, 2], [3]]) as number[][];
    expect(Array.from(values, (row) => Array.from(row))).toEqual([[1, 2], [3]]);
  });

  it("sets a map of strings", () => {
    const map = javaSetValue(vmType("Ljava/util/Map;"), { Host: "example.org" }) as Java.Wrapper;
    expect(String(map.get(Java.use("java.lang.String").$new("Host")))).toBe("example.org");
  });

  it("reports a class it can't build", () => {
    const fileType = typeOf("java.io.File", "getName").returnType;
    expect(() => javaSetValue(vmType("Ljava/io/File;"), "/tmp/x")).toThrow(SetNotSupported);
    expect(() => javaSetValue(vmType("Ljava/io/File;"), "/tmp/x")).toThrow("can't build an object of this class");
    expect(fileType.name).toBe("Ljava/lang/String;");
  });

  it("reports a value that doesn't fit the declared type", () => {
    expect(() => javaSetValue(byteArrayType, "text")).toThrow(SetNotSupported);
  });

  it("sets a large long exactly", () => {
    const max = { $integer: "9223372036854775807" };
    expect(String(javaSetValue(vmType("J"), max))).toBe("9223372036854775807");
    expect(String(javaSetValue(vmType("Ljava/lang/Long;"), max))).toBe("9223372036854775807");
    expect(Array.from(javaSetValue(vmType("[J"), [max, 1]) as unknown[], String)).toEqual(["9223372036854775807", "1"]);
    expect(() => javaSetValue(vmType("J"), { $integer: "9223372036854775808" })).toThrow("out of the range");
  });

  it("sets a long in an Object and a Bundle if an int is too small", () => {
    const object = javaSetValue(vmType("Ljava/lang/Object;"), 5000000000) as Java.Wrapper;
    expect(object.$className).toBe("java.lang.Long");
    const bundle = javaSetValue(vmType("Landroid/os/Bundle;"), { small: 1, large: 5000000000 }) as Java.Wrapper;
    expect(bundle.getInt("small")).toBe(1);
    expect(String(bundle.getLong("large"))).toBe("5000000000");
  });

  it("sets a StringBuilder from text", () => {
    const builder = javaSetValue(vmType("Ljava/lang/StringBuilder;"), "Grüezi") as Java.Wrapper;
    expect(builder.$className).toBe("java.lang.StringBuilder");
    expect(String(builder.toString())).toBe("Grüezi");
    expect(() => javaSetValue(vmType("Ljava/lang/StringBuilder;"), 7)).toThrow("needs a string");
  });

  it("sets a ByteBuffer from bytes", () => {
    const buffer = javaSetValue(vmType("Ljava/nio/ByteBuffer;"), { hex: "00ff" }) as Java.Wrapper;
    expect(buffer.remaining()).toBe(2);
    expect(buffer.get(1)).toBe(-1);
    expect(() => javaSetValue(vmType("Ljava/nio/ByteBuffer;"), "text")).toThrow("needs { hex: ... } or { base64: ... }");
  });
});
