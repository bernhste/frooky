import Java from "frida-java-bridge";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../../shared/defaultValues";
import { DecodedValue } from "../../shared/decoders/decodedValue";
import { JavaHook } from "./javaHook";
import { JavaHookEvent } from "./javaHookEvent";

const typesOf = (values: unknown) => (values as DecodedValue[]).map(({ type }) => type);

describe("JavaHookEvent.toJsonText()", () => {
  const hook: JavaHook = {
    method: Java.use("android.content.ClipData$Item").getText.overload(),
    methodName: "getText",
    methodType: "instance",
    inheritedBy: Java.use("android.app.Notification$Builder"),
    hookSettings: DEFAULT_HOOK_SETTINGS,
    decoderSettings: DEFAULT_BASE_DECODER_SETTINGS,
  };
  const value = (type: string): DecodedValue => ({ type, value: null });
  const event = new JavaHookEvent(
    hook,
    undefined,
    { in: [value("[B"), value("[I"), value("a.Outer$Inner")], out: [value("[B"), value("[I")] },
    value("[Ljava.lang.String;"),
  );

  it("writes all types and classes as in Java", () => {
    const { javaClass, declaringClass, argsIn, argsOut, returnValue } = JSON.parse(event.toJsonText());

    expect(javaClass).toBe("android.app.Notification.Builder");
    expect(declaringClass).toBe("android.content.ClipData.Item");
    expect(typesOf(argsIn)).toEqual(["byte[]", "int[]", "a.Outer.Inner"]);
    expect(typesOf(argsOut)).toEqual(["byte[]", "int[]"]);
    expect(returnValue).toEqual({ type: "java.lang.String[]", value: null });
  });

  it("writes all types and classes in the syntax of Frida with `fridaTypes`", () => {
    const { javaClass, declaringClass, argsIn, argsOut, returnValue } = JSON.parse(event.toJsonText(false, true));

    expect(javaClass).toBe("android.app.Notification$Builder");
    expect(declaringClass).toBe("android.content.ClipData$Item");
    expect(typesOf(argsIn)).toEqual(["[B", "[I", "a.Outer$Inner"]);
    expect(typesOf(argsOut)).toEqual(["[B", "[I"]);
    expect(returnValue).toEqual({ type: "[Ljava.lang.String;", value: null });
  });

  it("writes the class of an object decoded with `decoder: hashCode` like the types", () => {
    const decoded = { type: "java.lang.Object", value: "a.Outer$Inner", hashCode: "c437358" };
    const array = { type: "[I", value: "[I", hashCode: "1f2e3d4" };
    const outputOf = (fridaTypes: boolean) => JSON.parse(new JavaHookEvent(hook, undefined, { in: [decoded] }, array).toJsonText(false, fridaTypes));

    expect(outputOf(false).argsIn).toEqual([{ type: "java.lang.Object", value: "a.Outer.Inner", hashCode: "c437358" }]);
    expect(outputOf(false).returnValue).toEqual({ type: "int[]", value: "int[]", hashCode: "1f2e3d4" });
    expect(outputOf(true).argsIn).toEqual([decoded]);
    expect(outputOf(true).returnValue).toEqual(array);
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
    const { returnValue } = JSON.parse(new JavaHookEvent(hook, undefined, undefined, decoded).toJsonText());

    expect(returnValue).toEqual({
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
