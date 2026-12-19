import { onAndroid } from "../../shared/testSupport";
import { errnoName, errnoReader } from "./nativeErrno";

const ENOENT = { number: 2, name: "ENOENT", message: "No such file or directory" };
const MINUS_ONE = ptr("0xffffffffffffffff");

describe("errnoReader()", () => {
  it("reads the errno of a call that returns -1", () => {
    expect(errnoReader("int")(ptr("0xffffffff"), 2)).toEqual(ENOENT);
  });

  it("reads no errno for other return values, since errno is only set on an error", () => {
    expect(errnoReader("int")(ptr(3), 2)).toBeNull();
    expect(errnoReader("int")(ptr(0), 2)).toBeNull();
  });

  it("compares -1 in the size of the return type", () => {
    // an int's upper register bits are undefined, a ssize_t of -1 has all 64 bits set
    expect(errnoReader("int")(ptr("0x12345678ffffffff"), 2)).toEqual(ENOENT);
    expect(errnoReader("ssize_t")(ptr("0xffffffff"), 2)).toBeNull();
    expect(errnoReader("ssize_t")(MINUS_ONE, 2)).toEqual(ENOENT);
  });

  it("reads no errno for types whose value isn't in the return register", () => {
    expect(["float", "double", "void"].map((type) => errnoReader(type)(MINUS_ONE, 2))).toEqual([null, null, null]);
  });

  it("reads the errno of a pointer of NULL or MAP_FAILED", () => {
    expect(errnoReader("FILE *")(ptr(0), 13)).toEqual({ number: 13, name: "EACCES", message: "Permission denied" });
    // strerror() of bionic and of Darwin
    expect(errnoReader("void *")(MINUS_ONE, 12)).toEqual({
      number: 12,
      name: "ENOMEM",
      message: onAndroid ? "Out of memory" : "Cannot allocate memory",
    });
    expect(errnoReader("char *")(Memory.allocUtf8String("/data"), 2)).toBeNull();
  });

  it("names an errno by the values of this process's platform", () => {
    const econnrefused = onAndroid ? 111 : 61;
    expect(errnoReader("int")(ptr("0xffffffff"), econnrefused)).toEqual({
      number: econnrefused,
      name: "ECONNREFUSED",
      message: "Connection refused",
    });
  });
});

describe("errnoName()", () => {
  it("has the names of each platform, which differ above 34", () => {
    expect(errnoName(2, "linux")).toBe("ENOENT");
    expect(errnoName(11, "linux")).toBe("EAGAIN");
    expect(errnoName(11, "darwin")).toBe("EDEADLK");
    expect(errnoName(111, "linux")).toBe("ECONNREFUSED");
    expect(errnoName(61, "darwin")).toBe("ECONNREFUSED");
    expect(errnoName(9999, "linux")).toBeNull();
  });
});
