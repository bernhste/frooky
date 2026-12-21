import { AgentContext } from "../../shared/hook/agentContext";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../../shared/defaultValues";
import { HookSettings } from "../../shared/frookySettings";
import { normalizeInputParams, normalizeInputReturn } from "../../shared/inputParsing/inputDecodableTypes";
import { InputParamSettings } from "../../shared/inputParsing/inputSettings";
import { NativeOffsetHookDeclaration, NativeSymbolHookDeclaration } from "../../shared/hook/hookDeclaration";
import { enterHookCode, leaveHookCode } from "../../shared/hook/hookCodeGuard";
import { filteredCallCount } from "../../shared/hook/hook";
import { logger } from "../../shared/logger";
import { PlatformStackTrace } from "../../shared/platformStackTrace";
import { addressHashCode, sleepMilliseconds } from "../../shared/utils";
import { KnownLibrary } from "../knownFunctions";
import { NativeHook } from "./nativeHook";
import { NativeHookEvent } from "./nativeHookEvent";
import { isWaiting, LaterHooks, Resolution, Waiting } from "../../shared/hook/hookManager";
import { NativeHookManager } from "./nativeHookManager";
import { compileNamePattern } from "../../shared/namePattern";
import {
  canCompileCModule,
  describeWithCModule,
  ERRNO_LOCATION,
  itOnAndroid,
  itOnIos,
  LIBC,
  moduleDefining,
  onAndroid,
  untilHooked,
  waitUntil,
} from "../../shared/testSupport";

// resolveHooks() installs nothing, so it can run against always-loaded exports of the C library like atoi
const stackTrace: PlatformStackTrace = { build: () => ({ javaStackTrace: [], nativeStackTrace: [] }) };
const frookyAgent = {} as AgentContext;
// kept alive for the whole file: the Interceptor may still touch a function after detach()
const cm = canCompileCModule
  ? new CModule(`
  int countdown (int n) { return (n == 0) ? 0 : countdown (n - 1) + 1; }
  void write_val (int val, int *out) { *out = val * 2; }
  int add_one (int n) { return n + 1; }
  // called with more arguments than it declares, which are where the caller puts them
  int take_many (int n) { return n + 3; }
  int take_text (const void *text, int n) { return n; }
  // like read(2): writes 5 bytes into a larger buffer, returns how many, or -1 for an error
  int fill_hello (char *buf, int len, int fail) {
    if (fail) return -1;
    const char hello[] = "hello";
    for (int i = 0; i < 5; i++) buf[i] = hello[i];
    return 5;
  }
`)
  : null!;

// errno is `*__errno()` on Android, `*__error()` on iOS, see ERRNO_LOCATION. Module level like `cm`: its code must
// outlive the hooks on it.
const cmErrno = canCompileCModule
  ? new CModule(
      `
  extern int *__errno (void);
  int unlink_missing (int fail) {
    if (!fail) return 0;
    *__errno () = 2;
    return -1;
  }
`,
      { __errno: ERRNO_LOCATION },
    )
  : null!;

// qsort() calls compare_ints() from the C library, a NativeFunction call comes from Frida's agent: a callerFilter on
// the C library passes the first and drops the second. Returns -1 with errno ENOENT for different values in either
// order, as the order in which bionic's qsort() passes them differs between Android versions.
const cmCompare = canCompileCModule
  ? new CModule(
      `
  extern int *__errno (void);
  int compare_ints (const int *a, const int *b) {
    if (*a == *b) return 0;
    *__errno () = 2;
    return -1;
  }
`,
      { __errno: ERRNO_LOCATION },
    )
  : null!;
const qsort = new NativeFunction(Process.getModuleByName(LIBC).getExportByName("qsort"), "void", ["pointer", "size_t", "size_t", "pointer"]);

// sorts [first, second] with compare_ints(), one call from the C library
function sortTwo(first: number, second: number): void {
  const values = Memory.alloc(8);
  values.writeS32(first);
  values.add(4).writeS32(second);
  qsort(values, 2, 4, cmCompare.compare_ints);
}

// true if `promise` hasn't settled within 100 ms
async function isPending(promise: Promise<unknown>): Promise<boolean> {
  return Promise.race([promise.then(() => false), sleepMilliseconds(100).then(() => true)]);
}

// the LaterHooks of one declaration, what it was given, and `remove()`, which removes the declaration
function removableLaterHooks(
  wanted = true,
): LaterHooks<NativeHook[]> & { added: NativeHook[][]; wantedCalls: number; cancelled: number; remove: () => void } {
  let removed = !wanted;
  const cancellations: (() => void)[] = [];
  const later = {
    added: [] as NativeHook[][],
    wantedCalls: 0,
    cancelled: 0,
    wanted: () => {
      later.wantedCalls++;
      return !removed;
    },
    installed: (index: number, hooks: NativeHook[]) => {
      expect(index).toBe(0);
      later.added.push(hooks);
    },
    onRemoved: (_index: number, cancel: () => void) => {
      const counted = () => {
        later.cancelled++;
        cancel();
      };
      if (removed) counted();
      else cancellations.push(counted);
    },
    remove: () => {
      removed = true;
      for (const cancel of cancellations.splice(0)) cancel();
    },
  };
  return later;
}

// System libraries of iOS that the target app doesn't load by itself, each with a function it exports; the iOS tests
// load frameworks only (ios/testModules.ts) and leave these to this file. A library loads once per process, so each test
// takes the next one of which no module is loaded yet; iOS versions lack some of them.
const IOS_LIBRARIES = [
  { path: "/usr/lib/libncurses.5.4.dylib", symbol: "curses_version" },
  { path: "/usr/lib/libform.5.4.dylib", symbol: "new_form" },
  { path: "/usr/lib/libexslt.0.dylib", symbol: "exsltRegisterAll" },
  { path: "/usr/lib/libxslt.1.dylib", symbol: "xsltCleanupGlobals" },
  { path: "/usr/lib/libmecab.dylib", symbol: "mecab_version" },
  { path: "/usr/lib/libbsm.0.dylib", symbol: "au_open" },
  { path: "/usr/lib/libarchive.2.dylib", symbol: "archive_version_string" },
  { path: "/usr/lib/libbz2.1.0.dylib", symbol: "BZ2_bzlibVersion" },
  { path: "/usr/lib/liblzma.5.dylib", symbol: "lzma_version_string" },
  { path: "/usr/lib/libpcap.A.dylib", symbol: "pcap_lib_version" },
];

let dlopenPreflight: NativeFunction<number, [NativePointer]> | undefined;

// `pattern` matches the library's file name and no module that is loaded
function unloadedIosLibrary(): { name: string; path: string; symbol: string; pattern: string } {
  dlopenPreflight ??= new NativeFunction(Module.getGlobalExportByName("dlopen_preflight"), "bool", ["pointer"]);
  const loaded = Process.enumerateModules().map((module) => module.name);
  const reasons: string[] = [];
  for (const library of IOS_LIBRARIES) {
    const name = library.path.slice(library.path.lastIndexOf("/") + 1);
    const prefix = name.slice(0, name.indexOf("."));
    const loadedMatch = loaded.find((other) => other.startsWith(prefix));
    if (loadedMatch !== undefined) reasons.push(`${loadedMatch} loaded`);
    else if (dlopenPreflight(Memory.allocUtf8String(library.path)) === 0) reasons.push(`${name} absent`);
    else return { ...library, name, pattern: `${prefix}*.dylib` };
  }
  throw new Error(`The test needs a system library that isn't loaded, but none is: ${reasons.join("; ")}`);
}

// what a Resolution that waits for its class or module waits on: `waiting` settles once that loads
async function waitingOf<T>(resolution: Resolution<T>): Promise<Waiting<T>> {
  const result = await resolution;
  if (!isWaiting(result)) throw new Error("expected the hook to wait for its class or module");
  return result;
}

// the result of a Resolution, also one that comes later
async function eventually<T>(resolution: Resolution<T>): Promise<T> {
  const result = await resolution;
  return isWaiting(result) ? result.waiting : result;
}

// the results of Resolutions that the first lookup or the lookups at targetReady decide
async function resultsOf<T>(resolutions: Resolution<T>[]): Promise<T[]> {
  return Promise.all(
    resolutions.map(async (resolution) => {
      const result = await resolution;
      if (isWaiting(result)) throw new Error("expected a result, not a hook that waits for its class or module");
      return result;
    }),
  );
}

function nativeHook(module: string, symbol: string, overrides: Partial<NativeSymbolHookDeclaration> = {}): NativeSymbolHookDeclaration {
  return { module, symbol, hookSettings: DEFAULT_HOOK_SETTINGS, decoderSettings: DEFAULT_BASE_DECODER_SETTINGS, ...overrides };
}

function nativeOffsetHook(module: string, offset: string): NativeOffsetHookDeclaration {
  return { module, offset, hookSettings: DEFAULT_HOOK_SETTINGS, decoderSettings: DEFAULT_BASE_DECODER_SETTINGS };
}

// the module of pthread_mutex_lock: libc.so on Android, libsystem_pthread.dylib on iOS
const PTHREAD = moduleDefining("pthread_mutex_lock").name;
// the file header at the start of a module and its last byte
const HEADER = onAndroid ? { name: "ELF header", lastOffset: "0x3f" } : { name: "Mach-O header", lastOffset: "0x1f" };

describe("NativeHookManager", () => {
  describe("resolveHooks()", () => {
    it("resolves an exported symbol to its real address in the module", async () => {
      const manager = new NativeHookManager(stackTrace, frookyAgent);

      const results = await resultsOf(await manager.resolveHooks([nativeHook(LIBC, "atoi")]));

      expect(results).toHaveLength(1);
      const hooks = results[0] as NativeHook[];
      expect(hooks).not.toBeNull();
      expect(hooks).toHaveLength(1);
      expect(hooks[0].symbolName).toBe("atoi");
      expect(hooks[0].moduleName).toBe(LIBC);
      expect(hooks[0].address).toEqual(Process.getModuleByName(LIBC).getExportByName("atoi"));
    });

    it("resolves an offset in a code section to the module's base address plus the offset", async () => {
      const manager = new NativeHookManager(stackTrace, frookyAgent);
      const libc = Process.getModuleByName(LIBC);
      const atoiOffset = "0x" + libc.getExportByName("atoi").sub(libc.base).toString(16);

      const results = await resultsOf(await manager.resolveHooks([nativeOffsetHook(LIBC, atoiOffset)]));

      const hooks = results[0] as NativeHook[];
      expect(hooks).not.toBeNull();
      expect(hooks[0].symbolName).toBeUndefined();
      expect(hooks[0].offset).toBe(atoiOffset);
      expect(hooks[0].address).toEqual(libc.getExportByName("atoi"));
    });

    it("returns null when the offset is outside the module", async () => {
      const manager = new NativeHookManager(stackTrace, frookyAgent);
      const libc = Process.getModuleByName(LIBC);

      const results = await resultsOf(await manager.resolveHooks([nativeOffsetHook(LIBC, "0x" + libc.size.toString(16))]));

      expect(results).toEqual([null]);
    });

    itOnAndroid("returns null when the offset points to non-executable memory", async () => {
      const manager = new NativeHookManager(stackTrace, frookyAgent);

      // offset 0 is the ELF header, mapped read-only in libraries linked with separate code segments (lld, Android 10+)
      const results = await resultsOf(await manager.resolveHooks([nativeOffsetHook(LIBC, "0x0")]));

      expect(results).toEqual([null]);
    });

    it("returns null when the offset points into the module's file header, also where it is executable", async () => {
      const manager = new NativeHookManager(stackTrace, frookyAgent);
      const warnSpy = spyOn(logger, "warn");

      const results = await resultsOf(await manager.resolveHooks([nativeOffsetHook(LIBC, "0x0"), nativeOffsetHook(LIBC, HEADER.lastOffset)]));
      const messages = warnSpy.mock.calls.map(([message]) => message as string);
      warnSpy.mockRestore();

      expect(results).toEqual([null, null]);
      expect(messages).toEqual(
        ["0x0", HEADER.lastOffset].map(
          (offset) =>
            `Skipping hook for '${LIBC}+${offset}'. The offset points into the ${HEADER.name} at the start of the module, not to a function.`,
        ),
      );
    });

    // the __TEXT segment is executable, also where it holds no code
    itOnIos("returns null when the offset points into a data section of the executable __TEXT segment", async () => {
      const manager = new NativeHookManager(stackTrace, frookyAgent);
      const libc = Process.getModuleByName(LIBC);
      const cstring = libc.enumerateSections().find((section) => section.name === "__cstring");
      expect(cstring).toBeDefined();
      const offset = "0x" + cstring!.address.sub(libc.base).toString(16);
      expect(Process.findRangeByAddress(cstring!.address)?.protection).toBe("r-x");
      const warnSpy = spyOn(logger, "warn");

      const results = await resultsOf(await manager.resolveHooks([nativeOffsetHook(LIBC, offset)]));
      const messages = warnSpy.mock.calls.map(([message]) => message as string);
      warnSpy.mockRestore();

      expect(results).toEqual([null]);
      expect(messages[0]).toContain(
        `Skipping hook for '${LIBC}+${offset}'. The offset points into the section '__cstring', which holds data, not code`,
      );
    });

    itOnAndroid("returns null for a symbol the module exports as a variable", async () => {
      const manager = new NativeHookManager(stackTrace, frookyAgent);
      const warnSpy = spyOn(logger, "warn");

      const results = await resultsOf(await manager.resolveHooks([nativeHook(LIBC, "environ"), nativeHook(LIBC, "getenv")]));
      const messages = warnSpy.mock.calls.map(([message]) => message as string);
      warnSpy.mockRestore();

      expect(results[0]).toBeNull();
      expect(results[1]).toHaveLength(1);
      expect(messages).toEqual([
        "Skipping hook for 'environ'. Module 'libc.so' exports it as a variable, not as a function: a hook would overwrite its value.",
      ]);
    });

    it("keeps waiting for a module that isn't loaded", async () => {
      const manager = new NativeHookManager(stackTrace, frookyAgent);

      const [result] = await manager.resolveHooks([nativeHook("libDoesNotExist.so", "foo")]);

      expect(await isPending((await waitingOf(result)).waiting)).toBe(true);
    });

    it("returns null when the symbol does not exist in an otherwise resolved module", async () => {
      const manager = new NativeHookManager(stackTrace, frookyAgent);

      const results = await resultsOf(await manager.resolveHooks([nativeHook(LIBC, "thisSymbolDoesNotExist")]));

      expect(results).toEqual([null]);
    });

    it("resolves a '*' pattern to one hook per matching exported function", async () => {
      const manager = new NativeHookManager(stackTrace, frookyAgent);
      const pthread = Process.getModuleByName(PTHREAD);
      const functions = new Map(
        pthread
          .enumerateExports()
          .filter((e) => e.type === "function")
          .map((e) => [e.name, e.address.toString()]),
      );

      const results = await resultsOf(await manager.resolveHooks([nativeHook(PTHREAD, "pthread_mutex_*lock")]));

      const hooks = results[0] as NativeHook[];
      const names = hooks.map((hook) => hook.symbolName!);
      expect(names).toContain("pthread_mutex_lock");
      expect(names).toContain("pthread_mutex_unlock");
      for (const name of names) expect(name).toMatch(/^pthread_mutex_.*lock$/);
      hooks.forEach((hook) => expect(hook.address.toString()).toBe(String(functions.get(hook.symbolName!))));
      expect(new Set(hooks.map((hook) => hook.address.toString())).size).toBe(hooks.length);
    });

    // measured on Android, see BLOCKED_FUNCTIONS
    itOnAndroid("skips blocked functions that a '*' pattern matches", async () => {
      const manager = new NativeHookManager(stackTrace, frookyAgent);
      const warnSpy = spyOn(logger, "warn");

      const results = await resultsOf(await manager.resolveHooks([nativeHook(LIBC, "pthread_*specific")]));
      const warnings = warnSpy.mock.calls.map((call) => String(call[0])).join("\n");
      warnSpy.mockRestore();

      expect(results).toEqual([null]);
      expect(warnings).toContain("Skipping hook for native function 'pthread_getspecific'");
    });

    it("returns null when no exported function matches a '*' pattern", async () => {
      const manager = new NativeHookManager(stackTrace, frookyAgent);

      const results = await resultsOf(await manager.resolveHooks([nativeHook(LIBC, "thisSymbolDoesNotExist*")]));

      expect(results).toEqual([null]);
    });

    it("resolves the module once and shares that same Module instance across every hook that references it", async () => {
      // Process.getModuleByName can't be spied on, so this checks that both hooks get the same Module instance
      const manager = new NativeHookManager(stackTrace, frookyAgent);

      const results = await resultsOf(await manager.resolveHooks([nativeHook(LIBC, "atoi"), nativeHook(LIBC, "atol")]));

      const [atoiHooks, atolHooks] = results as NativeHook[][];
      expect(atoiHooks[0].module).toBe(atolHooks[0].module);
    });

    it("processes hooks for different modules independently", async () => {
      const manager = new NativeHookManager(stackTrace, frookyAgent);

      const other = onAndroid ? nativeHook("liblog.so", "__android_log_print") : nativeHook(PTHREAD, "pthread_mutex_lock");

      const results = await resultsOf(await manager.resolveHooks([nativeHook(LIBC, "atoi"), other]));

      expect(results).toHaveLength(2);
      for (const hooks of results) expect(hooks).toHaveLength(1);
    });

    itOnAndroid("installs the hooks of a module that loads later while it loads", async () => {
      // a system library the test app doesn't load by itself (checked on Android 15)
      const moduleName = "libcrypto_utils.so";
      const symbol = "android_pubkey_decode";
      expect(Process.findModuleByName(moduleName)).toBeNull();
      const manager = new NativeHookManager(stackTrace, frookyAgent);

      const pending = await manager.resolveHooks([nativeHook(moduleName, symbol)]);
      const module = Module.load(`/system/lib64/${moduleName}`);

      // no await since Module.load(): the hook was installed while the linker loaded the module
      expect(manager.hookIndex.describeHooksInModulesOf([module.base])).toEqual([`${moduleName}!${symbol}`]);
      expect(manager.hookIndex.isInHookedCode(module.base)).toBe(true);
      expect(manager.hookIndex.isInHookedCode(module.base.add(module.size))).toBe(false);
      const hooks = await eventually(pending[0]);
      expect(hooks![0].address).toEqual(module.getExportByName(symbol));
      expect(manager.registerHooks(hooks!)).toBe(1);
      manager.unregisterHooks(hooks!);
    });

    itOnAndroid("warns when a module loads before targetReady and its hooks wait for it, but not with installEarly: true", async () => {
      // system libraries the test app doesn't load by itself (checked on Android 12 to 17)
      const waitingModule = "libcap.so";
      const earlyModule = "libext2_uuid.so";
      expect(Process.findModuleByName(waitingModule)).toBeNull();
      expect(Process.findModuleByName(earlyModule)).toBeNull();
      let markReady: () => void = () => {};
      const agent = { isTargetReady: false, targetReady: new Promise<void>((resolve) => (markReady = resolve)) } as AgentContext;
      const manager = new NativeHookManager(stackTrace, agent);
      const early = { ...DEFAULT_HOOK_SETTINGS, installEarly: true };
      const warnSpy = spyOn(logger, "warn");

      try {
        const pending = await manager.resolveHooks(
          [nativeHook(waitingModule, "cap_init"), nativeHook(earlyModule, "uuid_generate", { hookSettings: early })],
          "hooks.yaml",
        );
        const waiting = Module.load(`/system/lib64/${waitingModule}`);
        const hookedEarly = Module.load(`/system/lib64/${earlyModule}`);

        expect(warnSpy.mock.calls.map((call) => String(call[0]))).toEqual([
          `Module '${waitingModule}' loads before targetReady: 1 hook on it is installed at targetReady, after its constructors and JNI_OnLoad ran. Set 'installEarly: true' to record their calls (hooks.yaml)`,
        ]);
        expect(manager.hookIndex.isInHookedCode(waiting.base)).toBe(false);
        expect(manager.hookIndex.isInHookedCode(hookedEarly.base)).toBe(true);

        markReady();
        const hooks = (await Promise.all(pending.map(eventually))).flatMap((moduleHooks) => moduleHooks ?? []);
        expect(manager.hookIndex.isInHookedCode(waiting.base)).toBe(true);
        manager.unregisterHooks(hooks);
      } finally {
        warnSpy.mockRestore();
      }
    });

    itOnAndroid("skips a symbol that the module only links from another library, and names that library", async () => {
      const manager = new NativeHookManager(stackTrace, frookyAgent);
      const libcMalloc = Process.getModuleByName("libc.so").getExportByName("malloc");
      const imports = Process.getModuleByName("libcutils.so").enumerateImports();
      expect(imports.find((i) => i.name === "malloc")?.address).toEqual(libcMalloc);
      const warnSpy = spyOn(logger, "warn");
      try {
        const [hooks] = await resultsOf(await manager.resolveHooks([nativeHook("libcutils.so", "malloc")]));

        expect(hooks).toBeNull();
        expect(String(warnSpy.mock.calls[0][0])).toBe(
          "Skipping hook for 'malloc'. Module 'libcutils.so' doesn't define it but links it from 'libc.so': hook it there with 'module: libc.so', and with 'callerFilter: { equals: libcutils.so }' for its calls from 'libcutils.so' only.",
        );
      } finally {
        warnSpy.mockRestore();
      }
    });

    itOnAndroid("stops waiting for a module once its declaration is removed, and hooks nothing when it loads", async () => {
      // a system library the test app doesn't load by itself (checked on Android 12)
      const moduleName = "libtinyalsa.so";
      expect(Process.findModuleByName(moduleName)).toBeNull();
      const manager = new NativeHookManager(stackTrace, frookyAgent);
      const later = removableLaterHooks();

      const [result] = await manager.resolveHooks([nativeHook(moduleName, "pcm_open")], undefined, later);
      const { waiting } = await waitingOf(result);
      later.remove();
      const module = Module.load(`/system/lib64/${moduleName}`);

      expect(later.cancelled).toBe(1);
      expect(manager.hookIndex.isInHookedCode(module.base)).toBe(false);
      expect(await isPending(waiting)).toBe(true);
    });

    // One test for a hook by name and one by pattern, as a test process has few system libraries that nothing loaded.
    itOnIos("installs the hooks of a library that loads later while dyld loads it, by its name and by a pattern", async () => {
      const { name, path, symbol, pattern } = unloadedIosLibrary();
      const manager = new NativeHookManager(stackTrace, frookyAgent);
      const patternManager = new NativeHookManager(stackTrace, frookyAgent);

      const pending = await manager.resolveHooks([nativeHook(name, symbol)]);
      const [byPattern] = await patternManager.resolveHooks([nativeHook(pattern, symbol)], undefined, removableLaterHooks());
      const { waiting } = await waitingOf(byPattern);
      const module = Module.load(path);

      // no await since Module.load(): the hook by name was installed while dyld loaded the library
      expect(module.name).toBe(name);
      expect(manager.hookIndex.describeHooksInModulesOf([module.base])).toEqual([`${name}!${symbol}`]);
      expect(manager.hookIndex.isInHookedCode(module.base)).toBe(true);
      const hooks = await eventually(pending[0]);
      const patternHooks = (await waiting)!;
      expect(hooks![0].address.strip().equals(module.getExportByName(symbol).strip())).toBe(true);
      expect(patternHooks.map((hook) => `${hook.moduleName}!${hook.symbolName}`)).toEqual([`${name}!${symbol}`]);
      expect(manager.registerHooks(hooks!)).toBe(1);
      manager.unregisterHooks(hooks!);
    });

    itOnIos("stops waiting for a library once its declaration is removed, and hooks nothing when it loads", async () => {
      const { name, path, symbol } = unloadedIosLibrary();
      const manager = new NativeHookManager(stackTrace, frookyAgent);
      const later = removableLaterHooks();

      const [result] = await manager.resolveHooks([nativeHook(name, symbol)], undefined, later);
      const { waiting } = await waitingOf(result);
      later.remove();
      const module = Module.load(path);

      expect(later.cancelled).toBe(1);
      expect(manager.hookIndex.isInHookedCode(module.base)).toBe(false);
      expect(await isPending(waiting)).toBe(true);
    });

    it("resolves the hooks of a loaded module while another module of the batch is still waited for", async () => {
      const manager = new NativeHookManager(stackTrace, frookyAgent);

      const [missingModuleResult, resolvedResult] = await manager.resolveHooks([nativeHook("libDoesNotExist.so", "foo"), nativeHook(LIBC, "atoi")]);

      expect((await eventually(resolvedResult))![0].symbolName).toBe("atoi");
      expect(await isPending((await waitingOf(missingModuleResult)).waiting)).toBe(true);
    });
  });

  // `libke*.so` matches no module the test app loads by itself, but libkeyutils.so and libkeystore2_crypto.so, which load
  // no other module matching it (checked on Android 12 and 15). `*e*I*` matches one function of libkeyutils.so,
  // keyctl_get_keyring_ID, and several of libkeystore2_crypto.so, e.g. CreateKeyId.
  describe("resolveHooks() with a module wildcard pattern", () => {
    // the C library and the libraries next to it: libc.so, libcutils.so, ... on Android, libsystem_*.dylib on iOS
    const LIBRARIES = onAndroid ? "lib*.so" : "libsystem_*";
    const targetsOf = (hooks: NativeHook[]) => hooks.map((hook) => `${hook.moduleName}!${hook.symbolName}`);

    const laterHooks = removableLaterHooks;

    it("resolves to the function in each loaded module whose name matches, without warning about the modules that don't export it", async () => {
      const manager = new NativeHookManager(stackTrace, frookyAgent);
      const warnSpy = spyOn(logger, "warn");
      try {
        const [hooks] = await resultsOf(await manager.resolveHooks([nativeHook(LIBRARIES, "atoi")]));

        expect(targetsOf(hooks!)).toContain(`${LIBC}!atoi`);
        // e.g. not libc's atoi again for libcutils.so, which links libc.so
        for (const hook of hooks!) {
          const module = Process.getModuleByName(hook.moduleName);
          expect(hook.address.compare(module.base) >= 0 && hook.address.compare(module.base.add(module.size)) < 0).toBe(true);
        }
        expect(hooks!.find((hook) => hook.moduleName === LIBC)!.address.toString()).toBe(
          Process.getModuleByName(LIBC).getExportByName("atoi").toString(),
        );
        expect(warnSpy).not.toHaveBeenCalled();
      } finally {
        warnSpy.mockRestore();
      }
    });

    it("hooks each exported function of the matching modules once", async () => {
      const manager = new NativeHookManager(stackTrace, frookyAgent);
      const [hooks] = await resultsOf(await manager.resolveHooks([nativeHook(LIBRARIES, "str*")]));
      const isLibrary = compileNamePattern(LIBRARIES);
      const exported = Process.enumerateModules()
        .filter((module) => isLibrary.test(module.name))
        .flatMap((module) => module.enumerateExports().filter(({ type, name }) => type === "function" && name.startsWith("str")));
      const addresses = hooks!.map((hook) => hook.address.toString());

      expect(new Set(addresses).size).toBe(addresses.length);
      expect(new Set(addresses)).toEqual(new Set(exported.map(({ address }) => address.toString())));
      for (const hook of hooks!) expect(hook.module.findExportByName(hook.symbolName!)?.toString()).toBe(hook.address.toString());
    });

    it("matches the name of a module, not its path, and takes '?' as a character", async () => {
      const names = Process.enumerateModules().map((module) => module.name);
      const directory = Process.getModuleByName(LIBC)
        .path.split("/")
        .find((part) => part.length > 0 && !names.some((name) => name.includes(part)))!;
      const manager = new NativeHookManager(stackTrace, frookyAgent);

      for (const pattern of [`*${directory}*`, LIBC.replace(".", "?")]) {
        const [result] = await manager.resolveHooks([nativeHook(pattern, "atoi")]);
        expect(await isPending((await waitingOf(result)).waiting)).toBe(true);
      }
    });

    itOnAndroid("skips a blocked function in the module the pattern matches", async () => {
      const manager = new NativeHookManager(stackTrace, frookyAgent);
      const warnSpy = spyOn(logger, "warn");
      try {
        const [result] = await manager.resolveHooks([nativeHook("libc*.so", "pthread_getspecific")]);

        expect(await isPending((await waitingOf(result)).waiting)).toBe(true);
        expect(String(warnSpy.mock.calls[0][0])).toContain("Skipping hook for native function 'pthread_getspecific' from module 'libc.so'");
      } finally {
        warnSpy.mockRestore();
      }
    });

    itOnAndroid("waits for the first matching module that loads with the function, and passes the hooks of the next ones to LaterHooks", async () => {
      expect(Process.findModuleByName("libkeyutils.so")).toBeNull();
      expect(Process.findModuleByName("libkeystore2_crypto.so")).toBeNull();
      const manager = new NativeHookManager(stackTrace, frookyAgent);
      const later = laterHooks();

      const [result] = await manager.resolveHooks([nativeHook("libke*.so", "*e*I*")], undefined, later);
      const { waiting } = await waitingOf(result);
      Module.load("/system/lib64/libkeyutils.so");
      const first = (await waiting)!;
      Module.load("/system/lib64/libkeystore2_crypto.so");
      await waitUntil(() => later.added.length > 0, "the hooks of libkeystore2_crypto.so");

      try {
        expect(targetsOf(first)).toEqual(["libkeyutils.so!keyctl_get_keyring_ID"]);
        expect(later.added).toHaveLength(1);
        expect(targetsOf(later.added[0])).toContain("libkeystore2_crypto.so!CreateKeyId");
        for (const hook of later.added[0]) expect(hook.moduleName).toBe("libkeystore2_crypto.so");
        expect(manager.registerHooks([...first, ...later.added[0]])).toBe(first.length + later.added[0].length);
      } finally {
        manager.unregisterHooks([...first, ...later.added.flat()]);
      }
    });

    itOnAndroid("stops looking once its declaration is removed, before a matching module loads", async () => {
      // a system library of every Android version (vold's) that the test app doesn't load by itself
      expect(Process.findModuleByName("libsysutils.so")).toBeNull();
      const manager = new NativeHookManager(stackTrace, frookyAgent);
      const later = laterHooks();

      const [result] = await manager.resolveHooks([nativeHook("libsysuti*.so", "*")], undefined, later);
      const { waiting } = await waitingOf(result);
      later.remove();
      const wantedCallsBeforeLoad = later.wantedCalls;
      const module = Module.load("/system/lib64/libsysutils.so");

      expect(later.cancelled).toBe(1);
      // the module watcher no longer asks about the declaration
      expect(later.wantedCalls).toBe(wantedCallsBeforeLoad);
      expect(manager.hookIndex.isInHookedCode(module.base)).toBe(false);
      expect(await isPending(waiting)).toBe(true);
    });

    itOnAndroid("stops looking once LaterHooks no longer wants the hooks", async () => {
      expect(Process.findModuleByName("libnetlink.so")).toBeNull();
      const manager = new NativeHookManager(stackTrace, frookyAgent);
      const later = laterHooks(false);
      // without the cancellation, the module watcher asks wanted() when a matching module loads
      later.onRemoved = () => {};

      const [result] = await manager.resolveHooks([nativeHook("libnetl*.so", "*")], undefined, later);
      const { waiting } = await waitingOf(result);
      const module = Module.load("/system/lib64/libnetlink.so");

      expect(later.wantedCalls).toBe(1);
      expect(manager.hookIndex.isInHookedCode(module.base)).toBe(false);
      expect(await isPending(waiting)).toBe(true);
    });
  });

  // installs a real Interceptor hook on libc's atoi() and calls it from the test; other threads of
  // the host process may call it too, so this only asserts on calls from before/after the detach
  describeWithCModule("registerHooks() / unregisterHooks()", () => {
    it("warns when a hook's function is already hooked under another name", async () => {
      const manager = new NativeHookManager(stackTrace, frookyAgent);
      const [hooks] = await resultsOf(await manager.resolveHooks([nativeHook(LIBC, "atoi")]));
      const sameName: NativeHook = { ...hooks![0] };
      const alias: NativeHook = { ...hooks![0], symbolName: "atoi_alias" };
      const warnSpy = spyOn(logger, "warn");
      try {
        manager.registerHooks([hooks![0], sameName]);
        expect(warnSpy).not.toHaveBeenCalled();

        manager.registerHooks([alias]);
        const messages = warnSpy.mock.calls.map((call) => String(call[0]));
        expect(messages).toEqual([
          `${LIBC}!atoi_alias is the same function as ${LIBC}!atoi (${alias.address}): each call is recorded once per hook.`,
        ]);
      } finally {
        warnSpy.mockRestore();
        manager.unregisterHooks([hooks![0], sameName, alias]);
      }
    });

    it("skips a hook whose length names no parameter, warns once and installs the others", async () => {
      const manager = new NativeHookManager(stackTrace, frookyAgent);
      const [[invalid], [valid]] = (await resultsOf(
        await manager.resolveHooks([
          { ...nativeHook(LIBC, "atoi"), params: normalizeInputParams([["void *", "str", { slice: { length: "nope" } }]]) },
          nativeHook(LIBC, "atol"),
        ]),
      )) as NativeHook[][];
      const warnSpy = spyOn(logger, "warn");
      try {
        expect(manager.registerHooks([invalid, valid])).toBe(1);
        expect(manager.registerHooks([invalid, valid])).toBe(1);
        expect(warnSpy.mock.calls.map(([message]) => message)).toEqual([
          `Failed to hook ${LIBC}!atoi: Error: 'slice.length: nope' of param 'str' names no parameter of the hook`,
        ]);
        expect(manager.describeInstalledHook(invalid)).toBeUndefined();
        expect(manager.describeInstalledHook(valid)).toBe(`${LIBC}!atol`);
      } finally {
        warnSpy.mockRestore();
        manager.unregisterHooks([invalid, valid]);
      }
    });

    it("lists the other hooks installed on the same function", async () => {
      const manager = new NativeHookManager(stackTrace, frookyAgent);
      const [[first], [second], [other]] = (await resultsOf(
        await manager.resolveHooks([nativeHook(LIBC, "atoi"), nativeHook(LIBC, "atoi"), nativeHook(LIBC, "atol")]),
      )) as NativeHook[][];
      try {
        manager.registerHooks([first, second, other]);

        expect(manager.otherHooksOnSameFunction(first)).toEqual([second]);
        expect(manager.otherHooksOnSameFunction(other)).toEqual([]);
        expect(manager.describeInstalledHook(second)).toBe(`${LIBC}!atoi`);
      } finally {
        manager.unregisterHooks([first, second, other]);
      }
      expect(manager.otherHooksOnSameFunction(first)).toEqual([]);
      expect(manager.describeInstalledHook(first)).toBeUndefined();
    });

    it("detaches the Interceptor listener", async () => {
      const agent = { addEventToLog: fn() } as unknown as AgentContext;
      const manager = new NativeHookManager(stackTrace, agent);
      const [hooks] = await resultsOf(await manager.resolveHooks([nativeHook(LIBC, "atoi")]));
      const atoi = new NativeFunction(hooks![0].address, "int", ["pointer"]);
      const input = Memory.allocUtf8String("42");

      expect(manager.registerHooks(hooks!)).toBe(1);
      expect(manager.describeInstalledHook(hooks![0])).toBe(`${LIBC}!atoi`);
      await untilHooked(
        () => atoi(input),
        () => (agent.addEventToLog as unknown as Mock).mock.calls.length > 0,
      );
      expect(atoi(input)).toBe(42);
      expect((agent.addEventToLog as unknown as Mock).mock.calls.length).toBeGreaterThan(0);

      manager.unregisterHooks(hooks!);
      expect(manager.describeInstalledHook(hooks![0])).toBeUndefined();
      (agent.addEventToLog as unknown as Mock).mockClear();
      expect(atoi(input)).toBe(42);
      expect(agent.addEventToLog as unknown as Mock).toHaveBeenCalledTimes(0);
    });

    it("drops a call from a module the callerFilter doesn't match, before decoding or building a stack trace", async () => {
      const events: NativeHookEvent[] = [];
      const agent = { addEventToLog: (event: NativeHookEvent) => events.push(event) } as unknown as AgentContext;
      let builds = 0;
      const countingStackTrace: PlatformStackTrace = {
        build: () => {
          builds++;
          return { javaStackTrace: [], nativeStackTrace: [] };
        },
      };
      const manager = new NativeHookManager(countingStackTrace, agent);
      const params = normalizeInputParams([["int", "n"]], DEFAULT_DECODER_SETTINGS);
      const hookSettings = { ...DEFAULT_HOOK_SETTINGS, nativeStackTrace: true, callerFilter: { equals: "never.so" } };
      const [hooks] = await resultsOf(await manager.resolveHooks([nativeHook(LIBC, "atoi", { params, hookSettings })]));
      const hook: NativeHook = { ...hooks![0], symbolName: "add_one", address: cm.add_one };
      // a hook without filter on the same function tells when the listener is committed
      const probe: NativeHook = { ...hooks![0], hookSettings: DEFAULT_HOOK_SETTINGS, symbolName: "add_one_probe", address: cm.add_one };

      manager.registerHooks([hook, probe]);
      try {
        const addOne = new NativeFunction(cm.add_one, "int", ["int"]);
        await untilHooked(
          () => addOne(1),
          () => events.length > 0,
        );
      } finally {
        manager.unregisterHooks([hook, probe]);
      }

      expect(events.length).toBeGreaterThan(0);
      for (const event of events) expect(event.symbol).toBe("add_one_probe");
      expect(builds).toBe(0);
    });

    it("drops a call whose argument doesn't match the argFilter before building a stack trace", async () => {
      const events: NativeHookEvent[] = [];
      const agent = { addEventToLog: (event: NativeHookEvent) => events.push(event) } as unknown as AgentContext;
      let builds = 0;
      const countingStackTrace: PlatformStackTrace = {
        build: () => {
          builds++;
          return { javaStackTrace: [], nativeStackTrace: ["0x1"] };
        },
      };
      const manager = new NativeHookManager(countingStackTrace, agent);
      const params = normalizeInputParams([["int", "n", { argFilter: { equals: 42 } }]], DEFAULT_DECODER_SETTINGS);
      const hookSettings = { ...DEFAULT_HOOK_SETTINGS, nativeStackTrace: true };
      const [hooks] = await resultsOf(await manager.resolveHooks([nativeHook(LIBC, "atoi", { params, hookSettings })]));
      const hook: NativeHook = { ...hooks![0], symbolName: "add_one", address: cm.add_one };

      manager.registerHooks([hook]);
      try {
        const addOne = new NativeFunction(cm.add_one, "int", ["int"]);
        await untilHooked(
          () => {
            addOne(7);
            addOne(42);
          },
          () => events.length > 0,
        );
      } finally {
        manager.unregisterHooks([hook]);
      }

      expect(builds).toBe(events.length);
      for (const event of events) {
        expect(event.argsIn).toEqual([{ type: "int", name: "n", value: 42 }]);
        expect(event.stackTrace?.nativeStackTrace).toEqual(["0x1"]);
      }
    });

    it("checks the callerFilter in native code and decodes the calls from matching modules", async () => {
      const events: NativeHookEvent[] = [];
      const agent = { addEventToLog: (event: NativeHookEvent) => events.push(event) } as unknown as AgentContext;
      const manager = new NativeHookManager(stackTrace, agent);
      const params = normalizeInputParams(
        [
          ["const int *", "a"],
          ["const int *", "b"],
        ],
        DEFAULT_DECODER_SETTINGS,
      );
      const returns = normalizeInputReturn(["int", { errno: true }], DEFAULT_DECODER_SETTINGS);
      const hookSettings = { ...DEFAULT_HOOK_SETTINGS, callerFilter: { equals: LIBC } };
      const [hooks] = await resultsOf(await manager.resolveHooks([nativeHook(LIBC, "atoi", { params, returns, hookSettings })]));
      const hook: NativeHook = { ...hooks![0], symbolName: "compare_ints", address: cmCompare.compare_ints };
      const debugSpy = spyOn(logger, "debug");

      manager.registerHooks([hook]);
      try {
        await untilHooked(
          () => sortTwo(1, 2),
          () => events.length > 0,
        );
        events.length = 0;
        const compareInts = new NativeFunction(cmCompare.compare_ints, "int", ["pointer", "pointer"]);
        const filteredBefore = filteredCallCount(hook);
        compareInts(Memory.alloc(8), Memory.alloc(8));
        compareInts(Memory.alloc(8), Memory.alloc(8));
        sortTwo(1, 2);

        expect(debugSpy.mock.calls.map((call) => String(call[0]))).toContain(`Caller filter on ${LIBC}!compare_ints: checked in native code`);
        expect(filteredCallCount(hook) - filteredBefore).toBe(2);
        expect(events).toHaveLength(1);
        expect(events[0].argsIn!).toHaveLength(2);
        expect(events[0].returnValue).toEqual({
          type: "int",
          value: -1,
          errno: { number: 2, name: "ENOENT", message: "No such file or directory" },
        });
      } finally {
        debugSpy.mockRestore();
        manager.unregisterHooks([hook]);
      }
    });

    it("decodes float arguments and return values when callerFilter is active", async () => {
      const events: NativeHookEvent[] = [];
      const agent = { addEventToLog: (event: NativeHookEvent) => events.push(event) } as unknown as AgentContext;
      const manager = new NativeHookManager(stackTrace, agent);
      const libm = moduleDefining("exp");
      // cexp(1 + 1i) must call exp(1) and then multiply by cos(1) + i*sin(1), so exp(1) is never inlined or tail-called.
      const cexp = new NativeFunction(libm.getExportByName("cexp"), ["double", "double"], ["double", "double"]);
      const exp = new NativeFunction(libm.getExportByName("exp"), "double", ["double"]);
      const params = normalizeInputParams([["double", "x"]], DEFAULT_DECODER_SETTINGS);
      const returns = normalizeInputReturn("double", DEFAULT_DECODER_SETTINGS);
      const hookSettings = { ...DEFAULT_HOOK_SETTINGS, callerFilter: { equals: libm.name } };
      const [hooks] = await resultsOf(await manager.resolveHooks([nativeHook(libm.name, "exp", { params, returns, hookSettings })]));
      const hook = hooks![0];
      const debugSpy = spyOn(logger, "debug");

      manager.registerHooks([hook]);
      try {
        await untilHooked(
          () => cexp(1, 1),
          () => events.length > 0,
        );
        events.length = 0;
        const filteredBefore = filteredCallCount(hook);
        const expectedExp1 = exp(1);
        cexp(1, 1);

        const expectedMode =
          Process.arch === "arm64"
            ? `Caller filter on ${libm.name}!exp: checked in native code`
            : `Caller filter on ${libm.name}!exp: checked in JS, as a hook reads CPU registers, and the native caller filter passes them on only on arm64, not on ${Process.arch}`;
        expect(debugSpy.mock.calls.map((call) => String(call[0]))).toContain(expectedMode);
        expect(filteredCallCount(hook) - filteredBefore).toBeGreaterThanOrEqual(1);
        expect(events.map((event) => [event.argsIn!.map((arg) => arg.value), event.returnValue!.value])).toContainEqual([[1], expectedExp1]);
      } finally {
        debugSpy.mockRestore();
        manager.unregisterHooks([hook]);
      }
    });

    it("switches to the JS listener while a hook on the same function needs native stack traces, and back", async () => {
      const events: NativeHookEvent[] = [];
      const agent = { addEventToLog: (event: NativeHookEvent) => events.push(event) } as unknown as AgentContext;
      const manager = new NativeHookManager(stackTrace, agent);
      const hookSettings = { ...DEFAULT_HOOK_SETTINGS, callerFilter: { equals: LIBC } };
      const [hooks] = await resultsOf(await manager.resolveHooks([nativeHook(LIBC, "atoi", { hookSettings })]));
      const hook: NativeHook = { ...hooks![0], symbolName: "compare_ints", address: cmCompare.compare_ints };
      const tracing: NativeHook = {
        ...hook,
        symbolName: "compare_ints_traced",
        hookSettings: { ...hookSettings, nativeStackTrace: true },
      };
      const debugSpy = spyOn(logger, "debug");
      const debugMessages = () => debugSpy.mock.calls.map((call) => String(call[0]));

      manager.registerHooks([hook]);
      try {
        manager.registerHooks([tracing]);
        expect(debugMessages()).toContain(`Caller filter on ${LIBC}!compare_ints_traced: checked in JS, as a hook records native stack traces`);
        await untilHooked(
          () => sortTwo(1, 2),
          () => events.some((event) => event.symbol === "compare_ints_traced"),
        );
        expect(events.map((event) => event.symbol)).toContain("compare_ints");

        manager.unregisterHooks([tracing]);
        expect(debugMessages()[debugMessages().length - 1]).toBe(`Caller filter on ${LIBC}!compare_ints: checked in native code`);
        events.length = 0;
        await untilHooked(
          () => sortTwo(1, 2),
          () => events.length > 0,
        );
        for (const event of events) expect(event.symbol).toBe("compare_ints");
      } finally {
        debugSpy.mockRestore();
        manager.unregisterHooks([hook, tracing]);
      }
    });

    it("keeps the arguments and stack trace of each call apart when calls overlap", async () => {
      // countdown(3) recurses down to countdown(0), so every onEnter runs before the first onLeave
      const events: NativeHookEvent[] = [];
      const agent = { addEventToLog: (event: NativeHookEvent) => events.push(event) } as unknown as AgentContext;
      let enterCount = 0;
      const countingStackTrace: PlatformStackTrace = { build: () => ({ javaStackTrace: [`enter ${enterCount++}`], nativeStackTrace: [] }) };
      const manager = new NativeHookManager(countingStackTrace, agent);
      const params = normalizeInputParams([["int", "n"]], DEFAULT_DECODER_SETTINGS);
      const returns = normalizeInputReturn("int", DEFAULT_DECODER_SETTINGS);
      const [hooks] = await resultsOf(
        await manager.resolveHooks([nativeHook(LIBC, "atoi", { params, returns, hookSettings: { ...DEFAULT_HOOK_SETTINGS, javaStackTrace: true } })]),
      );
      const hook: NativeHook = { ...hooks![0], symbolName: "countdown", address: cm.countdown };

      manager.registerHooks([hook]);
      await untilHooked(
        () => new NativeFunction(cm.countdown, "int", ["int"])(0),
        () => events.length > 0,
      );
      events.length = 0;
      enterCount = 0;
      try {
        expect(new NativeFunction(cm.countdown, "int", ["int"])(3)).toBe(3);
      } finally {
        manager.unregisterHooks([hook]);
      }

      // events are added on leave, innermost call first; countdown(n) was entered as call number 3 - n
      expect(events.map((event) => [event.argsIn![0].value, event.returnValue!.value, event.stackTrace!.javaStackTrace[0]])).toEqual([
        [0, 0, "enter 3"],
        [1, 1, "enter 2"],
        [2, 2, "enter 1"],
        [3, 3, "enter 0"],
      ]);
    });

    it("decodes out parameters in onLeave without accessing invalidated InvocationArgs", async () => {
      const events: NativeHookEvent[] = [];
      const agent = { addEventToLog: (event: NativeHookEvent) => events.push(event) } as unknown as AgentContext;
      const manager = new NativeHookManager(stackTrace, agent);
      const params = normalizeInputParams(
        [
          ["int", "val"],
          ["int *", "out", { direction: "out" }],
        ],
        DEFAULT_DECODER_SETTINGS,
      );
      const [hooks] = await resultsOf(await manager.resolveHooks([nativeHook(LIBC, "atoi", { params })]));
      const hook: NativeHook = { ...hooks![0], symbolName: "write_val", address: cm.write_val };

      manager.registerHooks([hook]);
      const writeVal = new NativeFunction(cm.write_val, "void", ["int", "pointer"]);
      const outBuf = Memory.alloc(4);
      outBuf.writeInt(0);

      await untilHooked(
        () => writeVal(21, outBuf),
        () => events.length > 0,
      );
      events.length = 0;
      try {
        writeVal(21, outBuf);
      } finally {
        manager.unregisterHooks([hook]);
      }

      expect(events).toHaveLength(1);
      expect(events[0].argsIn).toEqual([{ type: "int", name: "val", value: 21 }]);
      expect(events[0].argsOut).toEqual([{ type: "int *", name: "out", value: 42 }]);
    });

    it("adds the errno of a call that returns -1 with errno: true", async () => {
      const events: NativeHookEvent[] = [];
      const agent = { addEventToLog: (event: NativeHookEvent) => events.push(event) } as unknown as AgentContext;
      const manager = new NativeHookManager(stackTrace, agent);
      const params = normalizeInputParams([["int", "fail"]], DEFAULT_DECODER_SETTINGS);
      const returns = normalizeInputReturn(["int", { errno: true }], DEFAULT_DECODER_SETTINGS);
      const [hooks] = await resultsOf(await manager.resolveHooks([nativeHook(LIBC, "atoi", { params, returns })]));
      const hook: NativeHook = { ...hooks![0], symbolName: "unlink_missing", address: cmErrno.unlink_missing };

      manager.registerHooks([hook]);
      const unlinkMissing = new NativeFunction(cmErrno.unlink_missing, "int", ["int"]);
      await untilHooked(
        () => unlinkMissing(0),
        () => events.length > 0,
      );
      events.length = 0;
      try {
        unlinkMissing(0);
        unlinkMissing(1);
      } finally {
        manager.unregisterHooks([hook]);
      }

      expect(events.map((event) => event.returnValue)).toEqual([
        { type: "int", value: 0, errno: null },
        { type: "int", value: -1, errno: { number: 2, name: "ENOENT", message: "No such file or directory" } },
      ]);
    });

    it("adds the errno next to the value of any decoder", async () => {
      const events: NativeHookEvent[] = [];
      const agent = { addEventToLog: (event: NativeHookEvent) => events.push(event) } as unknown as AgentContext;
      const manager = new NativeHookManager(stackTrace, agent);
      const params = normalizeInputParams([["int", "fail"]], DEFAULT_DECODER_SETTINGS);
      const returns = normalizeInputReturn(["int", { decoder: "fd", errno: true }], DEFAULT_DECODER_SETTINGS);
      const [hooks] = await resultsOf(await manager.resolveHooks([nativeHook(LIBC, "atoi", { params, returns })]));
      const hook: NativeHook = { ...hooks![0], symbolName: "unlink_missing", address: cmErrno.unlink_missing };

      manager.registerHooks([hook]);
      const unlinkMissing = new NativeFunction(cmErrno.unlink_missing, "int", ["int"]);
      try {
        await untilHooked(
          () => unlinkMissing(1),
          () => events.length > 0,
        );
      } finally {
        manager.unregisterHooks([hook]);
      }

      expect(events[0].returnValue).toEqual({
        type: "int",
        value: { fd: -1, path: null },
        errno: { number: 2, name: "ENOENT", message: "No such file or directory" },
      });
    });

    it("decodes arguments of every size beyond the registers, also next to a callerFilter", async () => {
      const text = Memory.allocUtf8String("frooky");
      const values: [string, NativeFunctionArgumentType, NativeFunctionArgumentValue, unknown][] = [
        ...Array.from({ length: 8 }, (_, i): [string, "double", number, number] => ["double", "double", i + 0.5, i + 0.5]),
        ...Array.from({ length: 8 }, (_, i): [string, "int", number, number] => ["int", "int", -i - 1, -i - 1]),
        ["double", "double", 8.5, 8.5],
        ["float", "float", 9.25, 9.25],
        ["signed char", "int8", -3, -3],
        ["bool", "bool", 1, true],
        ["short", "int16", -300, -300],
        ["unsigned int", "uint32", 4000000000, 4000000000],
        ["const char *", "pointer", text, "frooky"],
        ["unsigned char", "uint8", 200, 200],
        ["long", "int64", int64("-9000000000"), "-9000000000"],
        ["float", "float", -1.5, -1.5],
        ["int", "int", 42, 42],
      ];
      const decodeWith = async (count: number, hookSettings: HookSettings) => {
        const called = values.slice(0, count);
        const events: NativeHookEvent[] = [];
        const agent = { addEventToLog: (event: NativeHookEvent) => events.push(event) } as unknown as AgentContext;
        const manager = new NativeHookManager(stackTrace, agent);
        const params = normalizeInputParams(
          called.map(([type]) => type),
          DEFAULT_DECODER_SETTINGS,
        );
        const [hooks] = await resultsOf(await manager.resolveHooks([nativeHook(LIBC, "atoi", { params, hookSettings })]));
        const hook: NativeHook = { ...hooks![0], symbolName: "take_many", address: cm.take_many };
        const takeMany = new NativeFunction(
          cm.take_many,
          "int",
          called.map(([, type]) => type),
        ) as unknown as (...args: NativeFunctionArgumentValue[]) => number;

        manager.registerHooks([hook]);
        try {
          await untilHooked(
            () => void takeMany(...called.map(([, , value]) => value)),
            () => events.length > 0,
          );
        } finally {
          manager.unregisterHooks([hook]);
        }
        return events[0].argsIn!.map(({ value }) => value);
      };

      expect(await decodeWith(values.length, DEFAULT_HOOK_SETTINGS)).toEqual(values.map(([, , , expected]) => expected));
      // Records every caller, but through the filter that runs in native code where it can.
      const filter = { ...DEFAULT_HOOK_SETTINGS, callerFilter: { not: { equals: "none" } } };
      expect(await decodeWith(20, filter)).toEqual(values.slice(0, 20).map(([, , , expected]) => expected));
    });

    it("reads text up to its terminator if the caller passes a negative length, and no other buffer", async () => {
      const ascii = Memory.allocUtf8String("text\0rest");
      const utf16 = Memory.allocUtf16String("text\0rest");
      const decodeWith = async (type: string, settings: InputParamSettings, text: NativePointer, n: number) => {
        const events: NativeHookEvent[] = [];
        const agent = { addEventToLog: (event: NativeHookEvent) => events.push(event) } as unknown as AgentContext;
        const manager = new NativeHookManager(stackTrace, agent);
        const params = normalizeInputParams(
          [
            [type, "text", { slice: { length: "n" }, ...settings }],
            ["int", "n"],
          ],
          DEFAULT_DECODER_SETTINGS,
        );
        const returns = normalizeInputReturn("int", DEFAULT_DECODER_SETTINGS);
        const [hooks] = await resultsOf(await manager.resolveHooks([nativeHook(LIBC, "atoi", { params, returns })]));
        const hook: NativeHook = { ...hooks![0], symbolName: "take_text", address: cm.take_text };
        const takeText = new NativeFunction(cm.take_text, "int", ["pointer", "int"]);
        manager.registerHooks([hook]);
        try {
          await untilHooked(
            () => void takeText(text, n),
            () => events.length > 0,
          );
        } finally {
          manager.unregisterHooks([hook]);
        }
        return [...(events[0].argsIn ?? []), ...(events[0].argsOut ?? [])].find(({ name }) => name === "text")!.value;
      };

      expect(await decodeWith("const char *", {}, ascii, -1)).toBe("text");
      expect(await decodeWith("const char *", {}, ascii, 2)).toBe("te");
      expect(await decodeWith("void *", { decoder: "string" }, ascii, -1)).toBe("text");
      expect(await decodeWith("void *", { decoder: "utf16" }, utf16, -1)).toBe("text");
      expect(await decodeWith("void *", { decoder: "utf16" }, utf16, 4)).toBe("te");
      expect(await decodeWith("void *", {}, ascii, -1)).toBeNull();
      expect(await decodeWith("char *", { direction: "out" }, ascii, -1)).toBeNull();
      expect(await decodeWith("char *", { direction: "out", slice: { length: "$ret" } }, ascii, -1)).toBeNull();
    });

    itOnIos("decodes CommonCrypto CC_SHA256 input and out digest buffer", async () => {
      const events: NativeHookEvent[] = [];
      const agent = { addEventToLog: (event: NativeHookEvent) => events.push(event) } as unknown as AgentContext;
      const manager = new NativeHookManager(stackTrace, agent);
      const params = normalizeInputParams(
        [
          ["const void *", "data", { slice: { length: "len" }, decoder: "string" }],
          ["uint32_t", "len"],
          ["unsigned char *", "md", { direction: "out", slice: { length: 32 }, decoder: "hex" }],
        ],
        DEFAULT_DECODER_SETTINGS,
      );
      const [hooks] = await resultsOf(await manager.resolveHooks([nativeHook("libcommonCrypto.dylib", "CC_SHA256", { params })]));
      expect(hooks).not.toBeNull();
      const sha256 = new NativeFunction(hooks![0].address, "pointer", ["pointer", "uint32", "pointer"]);
      const input = Memory.allocUtf8String("frooky");
      const digest = Memory.alloc(32);

      manager.registerHooks(hooks!);
      try {
        await untilHooked(
          () => sha256(input, 6, digest),
          () => events.some((e) => e.argsIn?.[0]?.value === "frooky"),
        );
      } finally {
        manager.unregisterHooks(hooks!);
      }

      const match = events.find((e) => e.argsIn?.[0]?.value === "frooky")!;
      expect(match.argsIn).toEqual([
        { type: "const void *", name: "data", value: "frooky" },
        { type: "uint32_t", name: "len", value: 6 },
      ]);
      expect(match.argsOut).toEqual([
        { type: "unsigned char *", name: "md", value: "0xe710c5b88dc209bb723ca261d2a1828cc1089fd23f9f81e92a079e0111219afc" },
      ]);
    });

    it("passes the decoded return value to an out param with slice.length: $ret", async () => {
      const events: NativeHookEvent[] = [];
      const agent = { addEventToLog: (event: NativeHookEvent) => events.push(event) } as unknown as AgentContext;
      const manager = new NativeHookManager(stackTrace, agent);
      const params = normalizeInputParams(
        [
          ["void *", "buf", { direction: "out", slice: { length: "$ret" }, decoder: "string" }],
          ["int", "len"],
          ["int", "fail"],
        ],
        DEFAULT_DECODER_SETTINGS,
      );
      const returns = normalizeInputReturn("int", DEFAULT_DECODER_SETTINGS);
      const [hooks] = await resultsOf(await manager.resolveHooks([nativeHook(LIBC, "atoi", { params, returns })]));
      const hook: NativeHook = { ...hooks![0], symbolName: "fill_hello", address: cm.fill_hello };

      manager.registerHooks([hook]);
      const fillHello = new NativeFunction(cm.fill_hello, "int", ["pointer", "int", "int"]);
      // the rest of the buffer isn't written: decoded with `len`, it would show up
      const buffer = Memory.allocUtf8String("xxxxxxxxxxxxxxx");

      await untilHooked(
        () => fillHello(buffer, 16, 0),
        () => events.length > 0,
      );
      events.length = 0;
      try {
        fillHello(buffer, 16, 0);
        fillHello(buffer, 16, 1);
      } finally {
        manager.unregisterHooks([hook]);
      }

      expect(events.map((event) => [event.argsOut, event.returnValue!.value])).toEqual([
        [[{ type: "void *", name: "buf", value: "hello" }], 5],
        // a negative length, e.g. -1 for an error, decodes as null
        [[{ type: "void *", name: "buf", value: null }], -1],
      ]);
    });

    it("takes slice.length: $ret from a return value with errno: true", async () => {
      const events: NativeHookEvent[] = [];
      const agent = { addEventToLog: (event: NativeHookEvent) => events.push(event) } as unknown as AgentContext;
      const manager = new NativeHookManager(stackTrace, agent);
      const params = normalizeInputParams([["void *", "buf", { direction: "out", slice: { length: "$ret" } }]], DEFAULT_DECODER_SETTINGS);
      const returns = normalizeInputReturn(["int", { errno: true }], DEFAULT_DECODER_SETTINGS);
      const [hooks] = await resultsOf(await manager.resolveHooks([nativeHook(LIBC, "atoi", { params, returns })]));
      const hook: NativeHook = { ...hooks![0], symbolName: "fill_hello", address: cm.fill_hello };
      const fillHello = new NativeFunction(cm.fill_hello, "int", ["pointer", "int", "int"]);
      const buffer = Memory.allocUtf8String("xxxxxxxxxxxxxxx");

      manager.registerHooks([hook]);
      try {
        await untilHooked(
          () => fillHello(buffer, 16, 0),
          () => events.length > 0,
        );
      } finally {
        manager.unregisterHooks([hook]);
      }

      expect(events[0].argsOut).toEqual([{ type: "void *", name: "buf", value: "hello" }]);
      expect(events[0].returnValue).toEqual({ type: "int", value: 5, errno: null });
    });

    it("records a call with a void return when the function is entered", async () => {
      const events: NativeHookEvent[] = [];
      const agent = { addEventToLog: (event: NativeHookEvent) => events.push(event) } as unknown as AgentContext;
      const manager = new NativeHookManager(stackTrace, agent);
      const returns = normalizeInputReturn("void", DEFAULT_DECODER_SETTINGS);
      const [hooks] = await resultsOf(await manager.resolveHooks([nativeHook(LIBC, "bsearch", { returns })]));
      const bsearch = new NativeFunction(hooks![0].address, "pointer", ["pointer", "pointer", "size_t", "size_t", "pointer"]);
      let eventsDuringCall = 0;
      const compare = new NativeCallback(() => ((eventsDuringCall = events.length), 0), "int", ["pointer", "pointer"]);
      const element = Memory.alloc(4);
      manager.registerHooks(hooks!);
      try {
        await untilHooked(
          () => bsearch(element, element, 1, 4, compare),
          () => eventsDuringCall > 0,
        );
      } finally {
        manager.unregisterHooks(hooks!);
      }

      expect(events[0].returnValue).toEqual({ type: "void", value: null });
    });

    describe("of a known function", () => {
      const knownLibraries: KnownLibrary[] = [{ modules: [LIBC], functions: { atoi: { params: [["const char *", "text"]], returns: "int" } } }];

      async function callAtoi(overrides: Partial<NativeSymbolHookDeclaration>): Promise<NativeHookEvent> {
        const events: NativeHookEvent[] = [];
        const agent = { addEventToLog: (event: NativeHookEvent) => events.push(event) } as unknown as AgentContext;
        const manager = new NativeHookManager(stackTrace, agent, { knownLibraries });
        const [hooks] = await resultsOf(await manager.resolveHooks([nativeHook(LIBC, "atoi", overrides)]));
        const atoi = new NativeFunction(hooks![0].address, "int", ["pointer"]);
        const text = Memory.allocUtf8String("42");
        manager.registerHooks(hooks!);
        try {
          await untilHooked(
            () => atoi(text),
            () => events.length > 0,
          );
        } finally {
          manager.unregisterHooks(hooks!);
        }
        return events[0];
      }

      it("decodes its arguments and return value without a declaration", async () => {
        const event = await callAtoi({});
        expect(event.argsIn).toEqual([{ type: "const char *", name: "text", value: "42" }]);
        expect(event.returnValue).toEqual({ type: "int", value: 42 });
      });

      it("decodes the return value of a hook that only declares params", async () => {
        const event = await callAtoi({ params: normalizeInputParams([["char *", "digits"]], DEFAULT_DECODER_SETTINGS) });
        expect(event.argsIn).toEqual([{ type: "char *", name: "digits", value: "42" }]);
        expect(event.returnValue).toEqual({ type: "int", value: 42 });

        const withoutArguments = await callAtoi({ params: [] });
        expect(withoutArguments.argsIn ?? []).toEqual([]);
        expect(withoutArguments.returnValue).toEqual({ type: "int", value: 42 });
      });

      it("decodes the arguments of a hook that only declares returns", async () => {
        const event = await callAtoi({ returns: normalizeInputReturn("bool", DEFAULT_DECODER_SETTINGS) });
        expect(event.argsIn).toEqual([{ type: "const char *", name: "text", value: "42" }]);
        expect(event.returnValue?.type).toBe("bool");
      });

      it("only uses the declaration of a hook that has params and returns", async () => {
        const event = await callAtoi({
          params: normalizeInputParams([["char *", "digits"]], DEFAULT_DECODER_SETTINGS),
          returns: normalizeInputReturn("bool", DEFAULT_DECODER_SETTINGS),
        });
        expect(event.argsIn).toEqual([{ type: "char *", name: "digits", value: "42" }]);
        expect(event.returnValue?.type).toBe("bool");
      });

      it("records only the calls with empty params and a void return", async () => {
        const event = await callAtoi({ params: [], returns: normalizeInputReturn("void", DEFAULT_DECODER_SETTINGS) });
        expect(event.argsIn ?? []).toEqual([]);
        expect(event.toJSON().returnValue).toBeUndefined();
      });
    });

    it("doesn't record the calls that hook code makes, also the code of a Java hook", async () => {
      const events: NativeHookEvent[] = [];
      const agent = { addEventToLog: (event: NativeHookEvent) => events.push(event) } as unknown as AgentContext;
      const addOne = new NativeFunction(cm.add_one, "int", ["int"]);
      // stands in for a decoder or a stack trace that calls the hooked function
      const reentrantStackTrace: PlatformStackTrace = {
        build: () => ({ javaStackTrace: [`inner ${addOne(100)}`], nativeStackTrace: [] }),
      };
      const manager = new NativeHookManager(reentrantStackTrace, agent);
      const params = normalizeInputParams([["int", "n"]], DEFAULT_DECODER_SETTINGS);
      const [hooks] = await resultsOf(
        await manager.resolveHooks([nativeHook(LIBC, "atoi", { params, hookSettings: { ...DEFAULT_HOOK_SETTINGS, javaStackTrace: true } })]),
      );
      const hook: NativeHook = { ...hooks![0], symbolName: "add_one", address: cm.add_one };

      manager.registerHooks([hook]);
      try {
        await untilHooked(
          () => addOne(0),
          () => events.length > 0,
        );
        events.length = 0;
        expect(addOne(1)).toBe(2);
        const tid = enterHookCode();
        try {
          expect(addOne(2)).toBe(3);
        } finally {
          leaveHookCode(tid!);
        }
      } finally {
        manager.unregisterHooks([hook]);
      }

      expect(events.map((event) => [event.argsIn![0].value, event.stackTrace!.javaStackTrace[0]])).toEqual([[1, "inner 101"]]);
    });

    describe("several hooks on the same function", () => {
      // each hook names its param differently, so an event tells which hook recorded it
      async function setup(...paramNames: (string | [string, InputParamSettings])[]) {
        const events: NativeHookEvent[] = [];
        const agent = { addEventToLog: (event: NativeHookEvent) => events.push(event) } as unknown as AgentContext;
        const manager = new NativeHookManager(stackTrace, agent);
        const returns = normalizeInputReturn("int", DEFAULT_DECODER_SETTINGS);
        const resolved = await resultsOf(
          await manager.resolveHooks(
            paramNames.map((param) => {
              const [name, settings] = typeof param === "string" ? [param, {}] : param;
              const params = normalizeInputParams([["int", name, settings]], DEFAULT_DECODER_SETTINGS);
              return nativeHook(LIBC, "atoi", { params, returns });
            }),
          ),
        );
        const hooks: NativeHook[] = resolved.map((hooks) => ({ ...hooks![0], symbolName: "add_one", address: cm.add_one }));
        const addOne = new NativeFunction(cm.add_one, "int", ["int"]);
        const recordedBy = () => events.map((event) => event.argsIn![0].name).sort();
        return { manager, hooks, events, addOne, recordedBy };
      }

      it("records one event per hook for each call", async () => {
        const { manager, hooks, events, addOne, recordedBy } = await setup("first", "second");

        expect(manager.registerHooks(hooks)).toBe(2);
        try {
          await untilHooked(
            () => addOne(0),
            () => new Set(recordedBy()).size === 2,
          );
          events.length = 0;
          expect(addOne(41)).toBe(42);
        } finally {
          manager.unregisterHooks(hooks);
        }

        expect(recordedBy()).toEqual(["first", "second"]);
        expect(events.map((event) => [event.argsIn![0].value, event.returnValue!.value])).toEqual([
          [41, 42],
          [41, 42],
        ]);
      });

      it("serializes the fields of an event in a fixed order", async () => {
        const { manager, hooks, events, addOne } = await setup("first");

        expect(manager.registerHooks(hooks)).toBe(1);
        try {
          await untilHooked(
            () => addOne(0),
            () => events.length > 0,
          );
        } finally {
          manager.unregisterHooks(hooks);
        }

        const order = [
          "id",
          "timestamp",
          "type",
          "module",
          "symbol",
          "offset",
          "address",
          "hashCode",
          "argsIn",
          "argsOut",
          "returnValue",
          "stackTrace",
        ];
        const keys = Object.keys(JSON.parse(JSON.stringify(events[0])));
        expect(keys).toEqual(order.filter((key) => keys.includes(key)));
        expect(keys).toContain("returnValue");
      });

      it("keeps recording with the remaining hook when one of them is unregistered", async () => {
        const { manager, hooks, events, addOne, recordedBy } = await setup("first", "second");
        const [first, second] = hooks;

        manager.registerHooks([first]);
        manager.registerHooks([second]);
        try {
          await untilHooked(
            () => addOne(0),
            () => new Set(recordedBy()).size === 2,
          );
          manager.unregisterHooks([first]);
          events.length = 0;
          addOne(1);
        } finally {
          manager.unregisterHooks([first, second]);
        }

        expect(recordedBy()).toEqual(["second"]);
        expect(manager.describeInstalledHook(first)).toBeUndefined();
      });

      for (const [removed, remaining] of [
        ["A", ["B", "C"]],
        ["B", ["A", "C"]],
        ["C", ["A", "B"]],
      ] as const) {
        it(`keeps recording with the other hooks when hook ${removed} of A, B and C is unregistered`, async () => {
          const { manager, hooks, events, addOne, recordedBy } = await setup("A", "B", "C");
          const byName = { A: hooks[0], B: hooks[1], C: hooks[2] };

          manager.registerHooks(hooks);
          try {
            await untilHooked(
              () => addOne(0),
              () => new Set(recordedBy()).size === 3,
            );
            manager.unregisterHooks([byName[removed]]);
            events.length = 0;
            expect(addOne(1)).toBe(2);
          } finally {
            manager.unregisterHooks(hooks);
          }

          expect(recordedBy()).toEqual([...remaining]);
          expect(manager.describeInstalledHook(byName[removed])).toBeUndefined();
        });
      }

      it("hooks the function again after every hook was unregistered", async () => {
        const { manager, hooks, events, addOne, recordedBy } = await setup("first", "second");
        const [first, second] = hooks;
        manager.registerHooks([first]);
        manager.unregisterHooks([first]);

        manager.registerHooks([second]);
        try {
          await untilHooked(
            () => addOne(0),
            () => events.length > 0,
          );
          events.length = 0;
          addOne(1);
        } finally {
          manager.unregisterHooks([second]);
        }

        expect(recordedBy()).toEqual(["second"]);
      });

      it("records nothing once every hook is unregistered", async () => {
        const { manager, hooks, events, addOne, recordedBy } = await setup("first", "second");

        manager.registerHooks(hooks);
        await untilHooked(
          () => addOne(0),
          () => new Set(recordedBy()).size === 2,
        );
        manager.unregisterHooks(hooks);
        events.length = 0;
        expect(addOne(1)).toBe(2);

        expect(events).toHaveLength(0);
      });

      it("records the same address and hashCode, the function's, from every hook", async () => {
        const events: NativeHookEvent[] = [];
        const agent = { addEventToLog: (event: NativeHookEvent) => events.push(event) } as unknown as AgentContext;
        const manager = new NativeHookManager(stackTrace, agent);
        const resolved = await resultsOf(await manager.resolveHooks([nativeHook(LIBC, "atoi"), nativeHook(LIBC, "atoi")]));
        const [first, second]: NativeHook[] = resolved.map((hooks) => ({
          ...hooks![0],
          symbolName: "add_one",
          address: cm.add_one,
        }));
        const addOne = new NativeFunction(cm.add_one, "int", ["int"]);

        manager.registerHooks([first, second]);
        try {
          await untilHooked(
            () => addOne(0),
            () => events.length >= 2,
          );
          events.length = 0;
          addOne(1);
        } finally {
          manager.unregisterHooks([first, second]);
        }

        expect(events.map((event) => event.address)).toEqual([cm.add_one.toString(), cm.add_one.toString()]);
        expect(events.map((event) => event.hashCode)).toEqual([addressHashCode(cm.add_one), addressHashCode(cm.add_one)]);
      });

      it("records with the other hooks when one hook's filter does not match", async () => {
        const { manager, hooks, events, addOne, recordedBy } = await setup(["filtered", { argFilter: { equals: 0 } }], "unfiltered");

        manager.registerHooks(hooks);
        try {
          await untilHooked(
            () => addOne(0),
            () => new Set(recordedBy()).size === 2,
          );
          events.length = 0;
          addOne(1);
        } finally {
          manager.unregisterHooks(hooks);
        }

        expect(recordedBy()).toEqual(["unfiltered"]);
      });
    });
  });
});

export {};
