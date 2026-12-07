import { TargetProtocolConformanceDescriptor } from "frida-swift-bridge/dist/abi/metadata.js";
import { TypeReferenceKind } from "frida-swift-bridge/dist/abi/metadatavalues.js";
import { loadedTypeDescriptors, qualifiedTypeName } from "./swiftBridgeWorkarounds";

// the qualified names of the loaded types, read once: listing every module's types takes a moment
let loadedNames: string[] | undefined;
const loadedTypeNames = (): string[] =>
  (loadedNames ??= loadedTypeDescriptors().map((descriptor) => qualifiedTypeName(descriptor) ?? descriptor.getFullTypeName()));

// A synthetic TargetProtocolConformanceDescriptor of kind IndirectTypeDescriptor whose indirect slot holds `target`
function indirectConformanceDescriptor(target: NativePointer): TargetProtocolConformanceDescriptor {
  const buffer = Memory.alloc(24);
  // typeRef at +4: relative offset +12 -> indirect pointer slot at +16
  buffer.add(4).writeS32(12);
  // flags at +12: TypeReferenceKind in bits 3..5
  buffer.add(12).writeU32(TypeReferenceKind.IndirectTypeDescriptor << 3);
  buffer.add(16).writePointer(target);
  return new TargetProtocolConformanceDescriptor(buffer);
}

describe("swiftBridgeWorkarounds", () => {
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

    it("lists the generic types apart, which the bridge can't build", () => {
      const generic = loadedTypeDescriptors(true).map((descriptor) => qualifiedTypeName(descriptor));

      expect(generic).toContain("Swift.Range");
      expect(generic).toContain("Swift.Optional");
      expect(loadedTypeNames()).not.toContain("Swift.Range");
    });
  });

  describe("TargetProtocolConformanceDescriptor.getTypeDescriptor()", () => {
    it("returns null for an unbound 0x0 indirect type descriptor, and the descriptor address otherwise", () => {
      const target = Memory.alloc(16);

      expect(indirectConformanceDescriptor(NULL).getTypeDescriptor() as NativePointer | null).toBeNull();
      expect(indirectConformanceDescriptor(target).getTypeDescriptor()).toEqual(target);
    });
  });
});
