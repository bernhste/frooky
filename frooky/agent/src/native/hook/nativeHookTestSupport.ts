import type { AgentContext } from "../../shared/hook/agentContext";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../../shared/defaultValues";
import type { NativeOffsetHookDeclaration, NativeSymbolHookDeclaration } from "../../shared/hook/hookDeclaration";
import type { PlatformStackTrace } from "../../shared/platformStackTrace";
import { sleepMilliseconds } from "../../shared/utils";
import type { NativeHook } from "./nativeHook";
import type { LaterHooks, Resolution, Waiting } from "../../shared/hook/hookManager";
import { isWaiting } from "../../shared/hook/hookManager";
import { canCompileCModule, ERRNO_LOCATION, LIBC, moduleDefining, onAndroid } from "../../shared/testSupport";

// resolveHooks() installs nothing, so it can run against always-loaded exports of the C library like atoi
export const stackTrace: PlatformStackTrace = { build: () => ({ javaStackTrace: [], nativeStackTrace: [] }) };
export const frookyAgent = {} as AgentContext;
// kept alive for the whole run: the Interceptor may still touch a function after detach()
export const cm = canCompileCModule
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
export const cmErrno = canCompileCModule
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
export const cmCompare = canCompileCModule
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
export function sortTwo(first: number, second: number): void {
  const values = Memory.alloc(8);
  values.writeS32(first);
  values.add(4).writeS32(second);
  qsort(values, 2, 4, cmCompare.compare_ints);
}

// true if `promise` hasn't settled within 100 ms
export async function isPending(promise: Promise<unknown>): Promise<boolean> {
  return Promise.race([promise.then(() => false), sleepMilliseconds(100).then(() => true)]);
}

// the LaterHooks of one declaration, what it was given, and `remove()`, which removes the declaration
export function removableLaterHooks(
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
// load frameworks only (ios/testModules.ts) and leave these to the native hook tests. A library loads once per process, so each test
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
export function unloadedIosLibrary(): { name: string; path: string; symbol: string; pattern: string } {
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
export async function waitingOf<T>(resolution: Resolution<T>): Promise<Waiting<T>> {
  const result = await resolution;
  if (!isWaiting(result)) throw new Error("expected the hook to wait for its class or module");
  return result;
}

// the result of a Resolution, also one that comes later
export async function eventually<T>(resolution: Resolution<T>): Promise<T> {
  const result = await resolution;
  return isWaiting(result) ? result.waiting : result;
}

// the results of Resolutions that the first lookup or the lookups at targetReady decide
export async function resultsOf<T>(resolutions: Resolution<T>[]): Promise<T[]> {
  return Promise.all(
    resolutions.map(async (resolution) => {
      const result = await resolution;
      if (isWaiting(result)) throw new Error("expected a result, not a hook that waits for its class or module");
      return result;
    }),
  );
}

export function nativeHook(module: string, symbol: string, overrides: Partial<NativeSymbolHookDeclaration> = {}): NativeSymbolHookDeclaration {
  return { module, symbol, hookSettings: DEFAULT_HOOK_SETTINGS, decoderSettings: DEFAULT_BASE_DECODER_SETTINGS, ...overrides };
}

export function nativeOffsetHook(module: string, offset: string): NativeOffsetHookDeclaration {
  return { module, offset, hookSettings: DEFAULT_HOOK_SETTINGS, decoderSettings: DEFAULT_BASE_DECODER_SETTINGS };
}

// the module of pthread_mutex_lock: libc.so on Android, libsystem_pthread.dylib on iOS
export const PTHREAD = moduleDefining("pthread_mutex_lock").name;
// the file header at the start of a module and its last byte
export const HEADER = onAndroid ? { name: "ELF header", lastOffset: "0x3f" } : { name: "Mach-O header", lastOffset: "0x1f" };
