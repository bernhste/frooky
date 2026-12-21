import Java from "frida-java-bridge";
import { DEFAULT_DECODER_SETTINGS } from "../../../shared/defaultValues";
import { JavaDecoderResolver } from "../javaDecoderResolver";

function globalReferencesOf(run: () => unknown): number {
  const script = Script as unknown as { bindWeak: (value: unknown, onRelease: () => void) => number };
  const { bindWeak } = script;
  let count = 0;
  script.bindWeak = (value, onRelease) => {
    count++;
    return bindWeak.call(script, value, onRelease);
  };
  try {
    run();
  } finally {
    script.bindWeak = bindWeak;
  }
  return count;
}

describe("Java references", () => {
  const uuid = () => Java.use("java.util.UUID").randomUUID();
  const listOf = (...elements: Java.Wrapper[]) => {
    const list = Java.use("java.util.ArrayList").$new();
    elements.forEach((element) => list.add(element));
    return list;
  };
  const values: [type: string, create: () => Java.Wrapper][] = [
    ["android.content.Intent", () => Java.use("android.content.Intent").$new("android.intent.action.VIEW")],
    ["java.util.ArrayList", () => listOf(uuid(), uuid())],
  ];

  values.forEach(([type, create]) => {
    it(`decodes a ${type} without a global reference, which Frida would delete later`, () => {
      const decoder = JavaDecoderResolver.resolveDecoder({ type, settings: DEFAULT_DECODER_SETTINGS });
      const value = create();
      const first = decoder.decode(value);

      expect(globalReferencesOf(() => expect(decoder.decode(value)).toEqual(first))).toBe(0);
    });
  });
});
