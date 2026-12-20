import { asSwiftObject } from "frida-swift-bridge/abi";
import { instanceFromJSNoJit } from "./decoders/swiftBridging";
import { optionalMetadata, swiftMetadata } from "./decoders/swiftTestValues";
import { itWithCModule, untilHooked } from "../../shared/testSupport";
import {
  attachWithoutDroppedCalls,
  decodeImportedCMemory,
  importedCKindOf,
  unwrapInterceptorValue,
  unwrapSwiftCharacter,
} from "./swiftBridgeWorkarounds";
import { seedFrozenSdkTypes } from "./swiftRuntimeTypes";

describe("swiftBridgeWorkarounds", () => {
  describe("unwrapInterceptorValue()", () => {
    it("unwraps POD Optional payloads and maps 'none' to null", () => {
      expect(unwrapInterceptorValue("none", "Swift.Optional<Swift.Int>")).toBeNull();
      expect(unwrapInterceptorValue({ some: int64(42) }, "Swift.Optional<Swift.Int>")).toEqual(int64(42));
      expect(unwrapInterceptorValue({ some: "frooky" }, "String?")).toBe("frooky");
      // Non-Optional enum cases named 'none' are preserved.
      expect(unwrapInterceptorValue("none", "MASTestApp.Mode")).toBe("none");
    });

    it("unwraps a non-POD Optional<Foundation.URL> SwiftValueObject", () => {
      seedFrozenSdkTypes();
      const instance = instanceFromJSNoJit(optionalMetadata("Foundation.URL"), null);
      try {
        expect(unwrapInterceptorValue(asSwiftObject(instance), "Swift.Optional<Foundation.URL>")).toBeNull();
      } finally {
        instance.dispose();
      }
    });
  });

  describe("importedCKindOf() / decodeImportedCMemory()", () => {
    it("identifies SDK C enums, option sets, and typed constants and decodes their underlying C values", () => {
      expect(importedCKindOf("__C.NSDataWritingOptions")).toBe("uint64");
      expect(importedCKindOf("__C.CLAuthorizationStatus")).toBe("int32");
      expect(importedCKindOf("__C.NSURLResourceKey")).toBe("object");

      const i32 = Memory.alloc(4).writeS32(-25300);
      const u64 = Memory.alloc(8).writeU64(uint64("18446744073709551615"));
      expect(decodeImportedCMemory("int32", i32)).toBe(-25300);
      expect(decodeImportedCMemory("uint64", u64)).toEqual(uint64("18446744073709551615"));
    });
  });

  describe("attachWithoutDroppedCalls()", () => {
    const atoi = new NativeFunction(Module.getGlobalExportByName("atoi"), "int", ["pointer"]);
    const text = Memory.allocUtf8String("42");

    itWithCModule("doesn't pass a dropped call on to the listener that is attached inside it", async () => {
      const calls: string[] = [];
      let drops = false;
      const interceptor = Interceptor;
      const listener = attachWithoutDroppedCalls(
        () => drops,
        () =>
          Interceptor.attach(atoi, {
            onEnter: () => void calls.push("enter"),
            onLeave: () => void calls.push("leave"),
          }),
      );
      try {
        expect(Interceptor).toBe(interceptor);
        await untilHooked(
          () => atoi(text),
          () => calls.length > 0,
        );
        calls.length = 0;
        drops = true;
        atoi(text);
        expect(calls).toEqual([]);
        drops = false;
        atoi(text);
        expect(calls).toEqual(["enter", "leave"]);
      } finally {
        listener.detach();
      }
    });

    it("restores the Interceptor if the attach fails", () => {
      const interceptor = Interceptor;
      const fail = () => {
        throw new Error("no signature");
      };
      expect(() => attachWithoutDroppedCalls(() => false, fail)).toThrow("no signature");
      expect(Interceptor).toBe(interceptor);
    });
  });

  describe("unwrapSwiftCharacter()", () => {
    it("unwraps _str field snapshots, SwiftValueObject facades, and direct strings", () => {
      const charInstance = instanceFromJSNoJit(swiftMetadata("Swift.Character"), { _str: "é" });
      try {
        expect(unwrapSwiftCharacter({ _str: "A" })).toBe("A");
        expect(unwrapSwiftCharacter(asSwiftObject(charInstance))).toBe("é");
        expect(unwrapSwiftCharacter("Z")).toBe("Z");
        expect(unwrapSwiftCharacter({ other: "A" })).toBeUndefined();
      } finally {
        charInstance.dispose();
      }
    });
  });
});
