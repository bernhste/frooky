import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../../shared/defaultValues";
import { describeObjcTarget, isObjcHookCollection, normalizeObjcHook, parseObjcMethodName } from "../../shared/inputParsing/inputObjcHookCollection";

describe("inputObjcHookCollection", () => {
  describe("isObjcHookCollection()", () => {
    it("tells Objective-C collections from the other kinds", () => {
      expect(isObjcHookCollection({ objcClass: "NSString", hooks: [] })).toBe(true);
      expect(isObjcHookCollection({ javaClass: "com.example.Foo", hooks: [] })).toBe(false);
      expect(isObjcHookCollection({ module: "libc.so", hooks: [] })).toBe(false);
    });
  });

  describe("parseObjcMethodName()", () => {
    it("splits off the method kind, with or without whitespace", () => {
      expect(parseObjcMethodName("-setObject:forKey:")).toEqual({ kind: "-", selector: "setObject:forKey:" });
      expect(parseObjcMethodName(" + URLWithString: ")).toEqual({ kind: "+", selector: "URLWithString:" });
    });

    it("leaves the kind out for a bare selector", () => {
      expect(parseObjcMethodName("init")).toEqual({ selector: "init" });
    });
  });

  describe("describeObjcTarget()", () => {
    it("writes the method as in Objective-C, ± for one without a kind", () => {
      expect(describeObjcTarget("NSUserDefaults", "- setObject:forKey:")).toBe("-[NSUserDefaults setObject:forKey:]");
      expect(describeObjcTarget("NSObject", "init")).toBe("±[NSObject init]");
    });
  });

  describe("normalizeObjcHook()", () => {
    const hookSettings = { ...DEFAULT_HOOK_SETTINGS };
    const decoderSettings = { ...DEFAULT_BASE_DECODER_SETTINGS };

    it("gives the same method however it is spaced", () => {
      const spaced = normalizeObjcHook("NSUserDefaults", " - setObject:forKey:", hookSettings, decoderSettings);
      const plain = normalizeObjcHook("NSUserDefaults", "-setObject:forKey:", hookSettings, decoderSettings);

      expect(spaced).toEqual(plain);
      expect(plain.method).toBe("-setObject:forKey:");
    });

    it("keeps includeSubclasses on every form, and leaves it out when false", () => {
      const forms = ["-length", ["-length", { maxItems: 4 }], { method: "-length" }] as const;

      for (const form of forms) {
        expect(normalizeObjcHook("NSData", form as never, hookSettings, decoderSettings, true).includeSubclasses).toBe(true);
        expect("includeSubclasses" in normalizeObjcHook("NSData", form as never, hookSettings, decoderSettings, false)).toBe(false);
      }
    });

    it("merges the settings of the short form with settings", () => {
      const hook = normalizeObjcHook("NSData", ["-writeToFile:atomically:", { maxItems: 4 }], hookSettings, decoderSettings);

      expect(hook.decoderSettings).toEqual({ ...decoderSettings, maxItems: 4 });
    });

    it("normalizes the params and returns of the expanded form with the merged settings", () => {
      const hook = normalizeObjcHook(
        "NSURL",
        { method: "+URLWithString:", params: [["NSString *", "string"]], returns: { decoder: "string" }, decoderSettings: { maxItems: 8 } },
        hookSettings,
        decoderSettings,
      );

      expect(hook.method).toBe("+URLWithString:");
      expect(hook.params!.map(({ type, name, settings }) => ({ type, name, maxItems: settings.maxItems }))).toEqual([
        { type: "NSString *", name: "string", maxItems: 8 },
      ]);
      expect([hook.returns!.decoder, hook.returns!.maxItems]).toEqual(["string", 8]);
    });
  });
});
