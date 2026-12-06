import { loadedTypeDescriptors, qualifiedTypeName, typeNameSuffixes } from "./swiftTypeDescriptors";

// the qualified names of the loaded types, read once: listing every module's types takes a moment
let loadedNames: string[] | undefined;
const loadedTypeNames = (): string[] =>
  (loadedNames ??= loadedTypeDescriptors().map((descriptor) => qualifiedTypeName(descriptor) ?? descriptor.getFullTypeName()));

describe("swiftTypeDescriptors", () => {
  describe("qualifiedTypeName()", () => {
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

  describe("typeNameSuffixes()", () => {
    it("lists the qualified name and each shorter one down to the type's own name", () => {
      expect(typeNameSuffixes("CryptoKit.Insecure.MD5")).toEqual(["CryptoKit.Insecure.MD5", "Insecure.MD5", "MD5"]);
      expect(typeNameSuffixes("MyApp.LoginViewModel")).toEqual(["MyApp.LoginViewModel", "LoginViewModel"]);
    });
  });
});
