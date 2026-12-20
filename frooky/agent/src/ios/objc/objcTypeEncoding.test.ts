import { fridaTypeFromEncoding, objcTypeNameFromEncoding, parseObjcMethodEncoding } from "./objcTypeEncoding";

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

    it("gives the types to call a method with structs with, and none if one of its types is unknown", () => {
      // -[NSString stringByReplacingCharactersInRange:withString:]
      expect(parseObjcMethodEncoding("@40@0:8{_NSRange=QQ}16@32").structCallTypes).toEqual({
        returnType: "pointer",
        argTypes: [["pointer", "pointer"], "pointer"],
      });
      expect(parseObjcMethodEncoding("{_NSRange=QQ}24@0:8@16").structCallTypes).toEqual({
        returnType: ["pointer", "pointer"],
        argTypes: ["pointer"],
      });
      expect(parseObjcMethodEncoding("v48@0:8{CGSize=dd}16(u=iq)32").structCallTypes).toBeUndefined();
      expect(parseObjcMethodEncoding("v32@0:8@16@24").structCallTypes).toBeUndefined();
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

  describe("fridaTypeFromEncoding()", () => {
    it("describes nested structs, arrays in structs and structs with field names", () => {
      expect(fridaTypeFromEncoding("{CGRect={CGPoint=dd}{CGSize=dd}}")).toEqual([
        ["double", "double"],
        ["double", "double"],
      ]);
      expect(fridaTypeFromEncoding("{?=[3f]cS}")).toEqual([[["float"], ["float"], ["float"]], "int8", "uint16"]);
      expect(fridaTypeFromEncoding('{CGPoint="x"d"y"d}')).toEqual(["double", "double"]);
      expect(fridaTypeFromEncoding('{Pair="key"@"NSString""value"^{Opaque}}')).toEqual(["pointer", "pointer"]);
    });

    it("describes no union, bit field, vector, opaque struct or C++ class", () => {
      for (const encoding of ["(u=iq)", "{Flags=b3b5}", "{?=}", "{Opaque}", "{Outer=d(u=iq)}", "{RefPtr<Foo>=^{Foo}}", "{std::string=^v}"]) {
        expect([encoding, fridaTypeFromEncoding(encoding)]).toEqual([encoding, undefined]);
      }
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
