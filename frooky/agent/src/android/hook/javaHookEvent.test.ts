import Java from "frida-java-bridge";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../../shared/defaultValues";
import { Param } from "../../shared/decoders/decodable";
import { DecodedValue } from "../../shared/decoders/decodedValue";
import { JavaHook } from "./javaHook";
import { JavaHookEvent } from "./javaHookEvent";

function hookWith(params: Pick<Param, "type" | "declaredType" | "direction">[]): JavaHook {
  return {
    method: Java.use("java.lang.String").length.overload(),
    methodName: "length",
    methodType: "instance",
    params: params.map((param) => ({ ...param, settings: DEFAULT_DECODER_SETTINGS })),
    hookSettings: DEFAULT_HOOK_SETTINGS,
    decoderSettings: DEFAULT_BASE_DECODER_SETTINGS,
  };
}

const typesOf = (values: unknown) => (values as DecodedValue[]).map(({ type }) => type);

describe("JavaHookEvent.toRecord()", () => {
  const hook = hookWith([
    { type: "[B", declaredType: "[B", direction: "in" },
    { type: "[B", declaredType: "byte[]", direction: "out" },
    { type: "[I", direction: "inout" },
    { type: "a.Outer$Inner", declaredType: "a.Outer.Inner", direction: "in" },
  ]);
  const value = (type: string): DecodedValue => ({ type, value: null });
  const event = new JavaHookEvent(
    hook,
    undefined,
    { in: [value("[B"), value("[I"), value("a.Outer$Inner")], out: [value("[B"), value("[I")] },
    value("[Ljava.lang.String;"),
  );

  it("writes types as in the hook file, and as in Java without one", () => {
    const { argsIn, argsOut, returnValue } = event.toRecord();

    expect(typesOf(argsIn)).toEqual(["[B", "int[]", "a.Outer.Inner"]);
    expect(typesOf(argsOut)).toEqual(["byte[]", "int[]"]);
    expect(returnValue).toEqual({ type: "java.lang.String[]", value: null });
  });

  it("writes all types in the syntax of Frida with `fridaTypes`", () => {
    const { argsIn, argsOut, returnValue } = event.toRecord(false, true);

    expect(typesOf(argsIn)).toEqual(["[B", "[I", "a.Outer$Inner"]);
    expect(typesOf(argsOut)).toEqual(["[B", "[I"]);
    expect(returnValue).toEqual({ type: "[Ljava.lang.String;", value: null });
  });

  it("writes the types inside a value as in Java, but doesn't change data of the app", () => {
    const decoded = {
      type: "android.os.Bundle",
      value: {
        roles: { type: "[Ljava.lang.String;", value: ["[B", "a$B"] },
        list: { type: "java.util.Arrays$ArrayList", value: [{ type: "[B", value: "0x00" }] },
        columns: { type: "android.content.ContentValues", value: { type: "[B", value: "a$B" } },
        big: uint64("0xffffffffffffffff"),
      },
    };
    const { returnValue } = new JavaHookEvent(hook, undefined, undefined, decoded).toRecord();

    expect(JSON.parse(JSON.stringify(returnValue))).toEqual({
      type: "android.os.Bundle",
      value: {
        roles: { type: "java.lang.String[]", value: ["[B", "a$B"] },
        list: { type: "java.util.Arrays.ArrayList", value: [{ type: "byte[]", value: "0x00" }] },
        columns: { type: "android.content.ContentValues", value: { type: "[B", value: "a$B" } },
        big: "18446744073709551615",
      },
    });
  });
});

export {};
