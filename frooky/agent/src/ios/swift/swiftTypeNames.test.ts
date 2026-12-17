import { matchesSwiftType } from "./swiftTypeNames";

describe("swiftTypeNames", () => {
  describe("matchesSwiftType()", () => {
    it("matches a type by the end of its module-qualified name", () => {
      expect(matchesSwiftType("String", "Swift.String")).toBe(true);
      expect(matchesSwiftType("Swift.String", "Swift.String")).toBe(true);
      expect(matchesSwiftType("Legacy.Checksum", "MyApp.Crypto.Legacy.Checksum")).toBe(true);
      expect(matchesSwiftType("NSDataBase64DecodingOptions", "__C.NSDataBase64DecodingOptions")).toBe(true);
      expect(matchesSwiftType("Int", "Swift.String")).toBe(false);
      expect(matchesSwiftType("Int64", "Swift.Int")).toBe(false);
      expect(matchesSwiftType("Other.Checksum", "MyApp.Crypto.Legacy.Checksum")).toBe(false);
    });

    it("matches an imported C type by the names of Apple's documentation", () => {
      expect(matchesSwiftType("Data.Base64DecodingOptions", "__C.NSDataBase64DecodingOptions")).toBe(true);
      expect(matchesSwiftType("Foundation.Data.Base64DecodingOptions", "__C.NSDataBase64DecodingOptions")).toBe(true);
      expect(matchesSwiftType("NSData.Base64DecodingOptions", "__C.NSDataBase64DecodingOptions")).toBe(true);
      expect(matchesSwiftType("URLRequest.CachePolicy", "__C.NSURLRequestCachePolicy")).toBe(true);
      expect(matchesSwiftType("Data.WritingOptions", "__C.NSDataBase64DecodingOptions")).toBe(false);
      expect(matchesSwiftType("Base64DecodingOptions", "__C.NSDataBase64DecodingOptions")).toBe(false);
      expect(matchesSwiftType("Data.Base64DecodingOptions", "Foundation.Data")).toBe(false);
    });

    it("matches Foundation's TimeInterval, an alias, by the type it names", () => {
      expect(matchesSwiftType("TimeInterval", "Swift.Double")).toBe(true);
      expect(matchesSwiftType("Foundation.TimeInterval", "Swift.Double")).toBe(true);
      expect(matchesSwiftType("[TimeInterval]", "Swift.Array<Swift.Double>")).toBe(true);
      expect(matchesSwiftType("TimeInterval", "Swift.Int")).toBe(false);
    });

    it("reads the sugar of arrays, dictionaries, Optionals and variadic arguments on both sides", () => {
      expect(matchesSwiftType("[Int]", "Swift.Array<Swift.Int>")).toBe(true);
      expect(matchesSwiftType("Array<Int>", "[Swift.Int]")).toBe(true);
      expect(matchesSwiftType("[String: Int]", "[Swift.String : Swift.Int]")).toBe(true);
      expect(matchesSwiftType("Dictionary<String, Int>", "[Swift.String : Swift.Int]")).toBe(true);
      expect(matchesSwiftType("URL?", "Swift.Optional<Foundation.URL>")).toBe(true);
      expect(matchesSwiftType("Optional<Int>", "Swift.Int?")).toBe(true);
      expect(matchesSwiftType("Int...", "Swift.Int...")).toBe(true);
      expect(matchesSwiftType("[String]", "[Swift.Int]")).toBe(false);
      expect(matchesSwiftType("[Int: Int]", "[Swift.String : Swift.Int]")).toBe(false);
      expect(matchesSwiftType("Int", "Swift.Int?")).toBe(false);
    });

    it("compares generic arguments only where the declared type has them", () => {
      expect(matchesSwiftType("Set<Int>", "Swift.Set<Swift.Int>")).toBe(true);
      expect(matchesSwiftType("Set", "Swift.Set<Swift.Int>")).toBe(true);
      expect(matchesSwiftType("Set<String>", "Swift.Set<Swift.Int>")).toBe(false);
    });

    it("compares tuples, closures and existentials element by element", () => {
      expect(matchesSwiftType("(Int, Double)", "(Swift.Int, Swift.Double)")).toBe(true);
      expect(matchesSwiftType("(name: String, isAdmin: Bool)", "(name: Swift.String, isAdmin: Swift.Bool)")).toBe(true);
      expect(matchesSwiftType("(user: String, isAdmin: Bool)", "(name: Swift.String, isAdmin: Swift.Bool)")).toBe(false);
      expect(matchesSwiftType("@escaping (String) -> Void", "@escaping (Swift.String) -> ()")).toBe(true);
      expect(matchesSwiftType("(Int) async throws -> String", "(Swift.Int) async throws -> Swift.String")).toBe(true);
      expect(matchesSwiftType("(Int) -> Int", "(Swift.Int) -> Swift.String")).toBe(false);
      expect(matchesSwiftType("any Shape", "any MyApp.Shape")).toBe(true);
      expect(matchesSwiftType("[String: Any]", "[Swift.String : Any]")).toBe(true);
      expect(matchesSwiftType("Int", "Any")).toBe(false);
    });

    it("ignores `inout`, which the symbol decides", () => {
      expect(matchesSwiftType("Int", "inout Swift.Int")).toBe(true);
      expect(matchesSwiftType("inout Int", "Swift.Int")).toBe(true);
    });

    it("matches every type to a generic parameter of the symbol", () => {
      expect(matchesSwiftType("[MyApp.DemoResult]", "A")).toBe(true);
      expect(matchesSwiftType("Int", "A.Element")).toBe(true);
      expect(matchesSwiftType("Int", "Self")).toBe(true);
    });
  });
});
