import { objcTypeNameFromEncoding, parseObjcMethodEncoding } from "./objcTypeEncoding";

describe("objcTypeEncoding", () => {
  describe("parseObjcMethodEncoding()", () => {
    it("reads the return type and the explicit arguments, without self and _cmd", () => {
      // -[NSUserDefaults setObject:forKey:]
      expect(parseObjcMethodEncoding("v32@0:8@16@24")).toEqual({ returnType: "void", argTypes: ["id", "id"] });
    });

    it("reads primitives and the class names of objects", () => {
      // -[NSData writeToFile:atomically:] with an extended encoding
      expect(parseObjcMethodEncoding('B28@0:8@"NSString"16B24')).toEqual({ returnType: "BOOL", argTypes: ["NSString *", "BOOL"] });
      expect(parseObjcMethodEncoding("@32@0:8r*16Q24")).toEqual({ returnType: "id", argTypes: ["char *", "unsigned long long"] });
    });

    it("reads an NSError ** out parameter as a pointer to an object", () => {
      // -[NSManagedObjectContext save:]
      expect(parseObjcMethodEncoding("B24@0:8^@16")).toEqual({ returnType: "BOOL", argTypes: ["id *"] });
    });

    it("skips structs, unions and arrays as a whole", () => {
      const signature = parseObjcMethodEncoding("v56@0:8{CGRect={CGPoint=dd}{CGSize=dd}}16(u=iq)48[4i]52");
      expect(signature.argTypes).toEqual(["struct CGRect", "union u", "array"]);
    });

    it("reads blocks, selectors and classes", () => {
      expect(parseObjcMethodEncoding("v40@0:8@?16:24#32").argTypes).toEqual(["block", "SEL", "Class"]);
    });

    it("throws for an encoding without self and _cmd", () => {
      expect(() => parseObjcMethodEncoding("v8@0")).toThrow();
    });

    it("throws for a malformed encoding", () => {
      expect(() => parseObjcMethodEncoding("v24@0:8{CGRect=dd16")).toThrow();
    });
  });

  describe("objcTypeNameFromEncoding()", () => {
    it("names pointers by their pointee", () => {
      expect(objcTypeNameFromEncoding("^i")).toBe("int *");
      expect(objcTypeNameFromEncoding("^*")).toBe("char **");
      expect(objcTypeNameFromEncoding("^v")).toBe("void *");
      expect(objcTypeNameFromEncoding("^{CGRect=dddd}")).toBe("void *");
    });
  });
});
