import { CallerFilter } from "../shared/frookySettings";
import { logger } from "../shared/logger";
import { LIBC, moduleDefining, onAndroid } from "../shared/testSupport";
import { NativeCallerFilter } from "./nativeCallerFilter";

describe("NativeCallerFilter", () => {
  const libc = Process.getModuleByName(LIBC);
  // another module next to the C library: libm.so on Android, libsystem_pthread.dylib on iOS
  const other = onAndroid ? Process.getModuleByName("libm.so") : moduleDefining("pthread_mutex_lock");
  const filters: NativeCallerFilter[] = [];
  const filterOn = (filter: CallerFilter, target = "test") => {
    const callerFilter = new NativeCallerFilter(filter, target);
    filters.push(callerFilter);
    return callerFilter;
  };

  afterEach(() => filters.splice(0).forEach((filter) => filter.dispose()));

  it("matches addresses inside the modules whose name matches", () => {
    for (const condition of [{ equals: LIBC }, { matches: `^${LIBC.replace(/\./g, "\\.")}$` }]) {
      const filter = filterOn(condition);
      expect(filter.matches(libc.base)).toBe(true);
      expect(filter.matches(libc.base.add(libc.size - 1))).toBe(true);
      expect(filter.matches(libc.base.add(libc.size))).toBe(false);
      expect(filter.matches(other.base)).toBe(false);
    }
    expect(filterOn({ startsWith: LIBC.slice(0, -1) }).matches(libc.base)).toBe(true);
    expect(filterOn({ startsWith: LIBC.slice(1) }).matches(libc.base)).toBe(false);
    expect(filterOn({ contains: LIBC.slice(1) }).matches(libc.base)).toBe(true);
  });

  it("matches all addresses outside the matching modules with 'not', also those of no module", () => {
    const filter = filterOn({ not: { equals: LIBC } });
    expect(filter.matches(libc.base)).toBe(false);
    expect(filter.matches(libc.base.add(libc.size - 1))).toBe(false);
    expect(filter.matches(libc.base.sub(1))).toBe(true);
    expect(filter.matches(libc.base.add(libc.size))).toBe(true);
    expect(filter.matches(other.base)).toBe(true);
    expect(filter.matches(Memory.alloc(8))).toBe(true);
    expect(filterOn({ not: { equals: "never.so" } }).matches(libc.base)).toBe(true);
  });

  it("finds an address in any of many modules, and none between them", () => {
    const region = Memory.alloc(64 * Process.pageSize);
    const modules = Array.from(
      { length: 32 },
      (_, i) => ({ name: `many${i}.so`, base: region.add(i * 2 * Process.pageSize), size: Process.pageSize }) as Module,
    );
    const only = filterOn({ startsWith: "many" });
    const except = filterOn({ not: { startsWith: "many" } });
    // Loaded in another order than that of their addresses.
    for (const module of [...modules.filter((_, i) => i % 3 !== 0).reverse(), ...modules.filter((_, i) => i % 3 === 0)]) {
      only.addModule(module);
      except.addModule(module);
    }

    for (const { base, size } of modules) {
      const addresses = [base, base.add(size - 1), base.add(size), base.add(2 * size - 1)];
      expect(addresses.map((address) => only.matches(address))).toEqual([true, true, false, false]);
      expect(addresses.map((address) => except.matches(address))).toEqual([false, false, true, true]);
    }
  });

  it("describes what it records", () => {
    expect(filterOn({ equals: LIBC }, `${LIBC}!atoi`).describe()).toBe(`Caller filter on ${LIBC}!atoi: records calls from ${LIBC}`);
    expect(filterOn({ equals: "never.so" }).describe()).toContain('no loaded module matches {"equals":"never.so"}');
    expect(filterOn({ not: { equals: LIBC } }).describe()).toBe(`Caller filter on test: records all calls except those from ${LIBC}`);
    expect(filterOn({ not: { equals: "never.so" } }).describe()).toBe("Caller filter on test: records all calls");
  });

  it("matches nothing without a matching module, and after dispose()", () => {
    for (const condition of [{ equals: other.name }, { not: { equals: LIBC } }]) {
      const disposed = filterOn(condition);
      expect(disposed.matches(other.base)).toBe(true);
      disposed.dispose();
      expect(disposed.matches(other.base)).toBe(false);
    }
    expect(filterOn({ equals: "never.so" }).matches(libc.base)).toBe(false);
  });

  it("follows the modules that are loaded and unloaded", () => {
    const loaded = { name: "later.so", base: Memory.alloc(Process.pageSize), size: Process.pageSize } as Module;
    const only = filterOn({ equals: "later.so" });
    const except = filterOn({ not: { equals: "later.so" } });
    const state = () => [only, except].map((filter) => filter.matches(loaded.base));
    expect(state()).toEqual([false, true]);
    for (const filter of [only, except]) filter.addModule(loaded);
    expect(state()).toEqual([true, false]);
    for (const filter of [only, except]) filter.removeModule(loaded);
    expect(state()).toEqual([false, true]);
  });

  it("warns once per filter that matches no loaded module, and logs when one loads", () => {
    const warnSpy = spyOn(logger, "warn");
    const infoSpy = spyOn(logger, "info");
    try {
      const misspelled = filterOn({ equals: "warned.so" });
      misspelled.report();
      filterOn({ equals: "warned.so" }).report();
      filterOn({ equals: LIBC }).report();
      filterOn({ not: { equals: "warned.so" } }).report();
      expect(warnSpy.mock.calls).toEqual([
        ['No loaded module matches the callerFilter {"equals":"warned.so"}: its hooks drop all calls until one loads'],
      ]);
      misspelled.addModule({ name: "warned.so", base: Memory.alloc(8), size: 8 } as Module);
      expect(infoSpy.mock.calls).toEqual([['The callerFilter {"equals":"warned.so"} now matches warned.so']]);
    } finally {
      warnSpy.mockRestore();
      infoSpy.mockRestore();
    }
  });
});

export {};
