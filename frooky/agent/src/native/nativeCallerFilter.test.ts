import { exactName, LIBC, moduleDefining, onAndroid } from "../shared/testSupport";
import { NativeCallerFilter } from "./nativeCallerFilter";

describe("NativeCallerFilter", () => {
  const libc = Process.getModuleByName(LIBC);
  // another module next to the C library: libm.so on Android, libsystem_pthread.dylib on iOS
  const other = onAndroid ? Process.getModuleByName("libm.so") : moduleDefining("pthread_mutex_lock");

  it("matches addresses inside the modules whose name matches", () => {
    const filter = new NativeCallerFilter([exactName(LIBC)], "test");
    try {
      expect(filter.matches(libc.base)).toBe(true);
      expect(filter.matches(libc.base.add(libc.size - 1))).toBe(true);
      expect(filter.matches(libc.base.add(libc.size))).toBe(false);
      expect(filter.matches(other.base)).toBe(false);
    } finally {
      filter.dispose();
    }
  });

  it("describes the matching modules", () => {
    const filter = new NativeCallerFilter([exactName(LIBC)], `${LIBC}!atoi`);
    const none = new NativeCallerFilter(["^never\\.so$"], `${LIBC}!atol`);
    try {
      expect(filter.describe()).toBe(`Caller filter on ${LIBC}!atoi: records calls from ${LIBC}`);
      expect(none.describe()).toContain("no loaded module matches ^never\\.so$");
    } finally {
      filter.dispose();
      none.dispose();
    }
  });

  it("matches nothing without a matching module, and after dispose()", () => {
    const none = new NativeCallerFilter(["^never\\.so$"], "test");
    const disposed = new NativeCallerFilter([exactName(LIBC), exactName(other.name)], "test");
    expect(disposed.matches(other.base)).toBe(true);
    disposed.dispose();
    try {
      expect(none.matches(libc.base)).toBe(false);
      expect(disposed.matches(other.base)).toBe(false);
    } finally {
      none.dispose();
    }
  });
});

export {};
