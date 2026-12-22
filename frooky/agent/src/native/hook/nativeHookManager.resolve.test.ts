import type { AgentContext } from "../../shared/hook/agentContext";
import { DEFAULT_HOOK_SETTINGS } from "../../shared/defaultValues";
import { logger } from "../../shared/logger";
import type { NativeHook } from "./nativeHook";
import { NativeHookManager } from "./nativeHookManager";
import { compileNamePattern } from "../../shared/namePattern";
import { itOnAndroid, itOnIos, LIBC, onAndroid, waitUntil } from "../../shared/testSupport";
import {
  stackTrace,
  frookyAgent,
  isPending,
  removableLaterHooks,
  unloadedIosLibrary,
  waitingOf,
  eventually,
  resultsOf,
  nativeHook,
  nativeOffsetHook,
  PTHREAD,
  HEADER,
} from "./nativeHookTestSupport";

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
});
