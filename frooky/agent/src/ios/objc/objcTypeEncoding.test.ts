import type { StructLayout } from "./objcTypeEncoding";
import { layoutFromEncoding, objcTypeNameFromEncoding, parseObjcMethodEncoding } from "./objcTypeEncoding";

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

  describe("layoutFromEncoding()", () => {
    const fieldsOf = (encoding: string) =>
      (layoutFromEncoding(encoding) as StructLayout).fields.map(({ name, offset, layout }) => [name, offset, layout.size]);

    it("aligns the fields of structs, also nested ones and arrays, and keeps their names", () => {
      expect(fieldsOf("{CGRect={CGPoint=dd}{CGSize=dd}}")).toEqual([
        [undefined, 0, 16],
        [undefined, 16, 16],
      ]);
      expect(fieldsOf("{?=c[3f]Sq}")).toEqual([
        [undefined, 0, 1],
        [undefined, 4, 12],
        [undefined, 16, 2],
        [undefined, 24, 8],
      ]);
      expect(fieldsOf('{Pair="key"@"NSString""value"^{Opaque}}')).toEqual([
        ["key", 0, 8],
        ["value", 8, 8],
      ]);
      expect(layoutFromEncoding("{?=qc}")!.size).toBe(16);
    });

    it("knows no union, bit field, vector, opaque struct or C++ class", () => {
      for (const encoding of ["(u=iq)", "{Flags=b3b5}", "{?=}", "{Opaque}", "{Outer=d(u=iq)}", "{RefPtr<Foo>=^{Foo}}", "{std::string=^v}"]) {
        expect([encoding, layoutFromEncoding(encoding)]).toEqual([encoding, undefined]);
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
