import type { RuntimeInstance } from "frida-swift-bridge/dist/lib/types.js";
import { untilHooked } from "../../shared/testSupport";
import { attachSwiftHook, loadedTypeDescriptors, qualifiedTypeName } from "./swiftBridgeWorkarounds";

// the qualified names of the loaded types, read once: listing every module's types takes a moment
let loadedNames: string[] | undefined;
const loadedTypeNames = (): string[] =>
  (loadedNames ??= loadedTypeDescriptors().map((descriptor) => qualifiedTypeName(descriptor) ?? descriptor.getFullTypeName()));

// A C function without a Swift symbol, which the bridge's own attach() can't look up. Module level: its code must
// outlive the hooks on it.
const cm = new CModule(`
  long add_one (long value) {
    return value + 1;
  }
`);
const addOne = new NativeFunction(cm.add_one, "long", ["long"]);

// the 8 bytes of a Swift.Int the bridge gives a hook
const intOf = (value: RuntimeInstance): number => value.handle.readS64().toNumber();

describe("swiftBridgeWorkarounds", () => {
  describe("attachSwiftHook()", () => {
    it("maps the arguments and the return value by the demangled symbol it gets, without looking the address up", async () => {
      const seen: string[] = [];
      const listener = attachSwiftHook(cm.add_one, "static Frooky.Test.addOne(Swift.Int) -> Swift.Int", {
        onEnter(args) {
          seen.push(`in ${intOf(args[0])}`);
        },
        onLeave(returnValue) {
          seen.push(`out ${intOf(returnValue)}`);
        },
      });
      try {
        await untilHooked(
          () => addOne(41),
          () => seen.length > 0,
        );
      } finally {
        listener.detach();
        Interceptor.flush();
      }

      expect(seen).toEqual(["in 41", "out 42"]);
    });
  });

  describe("loadedTypeDescriptors(), qualifiedTypeName()", () => {
    it("names a top-level type by its module and name, and a nested one with the types it is nested in", () => {
      const names = loadedTypeNames();

      expect(names).toContain("MASTestApp.MastgTest");
      expect(names).toContain("MASTestApp.MastgTest.Direction");
      expect(names).toContain("MASTestApp.MastgCrypto.Legacy.Checksum");
    });

    it("lists each of the nested types of a module that have the same name, which the bridge keeps one of", () => {
      const privateKeys = loadedTypeNames().filter((name) => /^CryptoKit\.P256\.\w+\.PrivateKey$/.test(name));

      expect(privateKeys).toContain("CryptoKit.P256.Signing.PrivateKey");
      expect(privateKeys).toContain("CryptoKit.P256.KeyAgreement.PrivateKey");
    });
  });
});
