import { moduleRegistry } from "./moduleRegistry";
import { isLinkerBusy } from "./unsafeContext";

// Frida 17 accepts { backtracer, limit } (not in @types/frida-gum yet).
type BacktraceWithOptions = (context: CpuContext | undefined, options: { backtracer: Backtracer; limit: number }) => NativePointer[];
const backtrace = Thread.backtrace as unknown as BacktraceWithOptions;

// DebugSymbol.fromAddress() takes ~35 us per frame and return addresses recur.
const MAX_CACHED_SYMBOLS = 10_000;
const symbolCache = new Map<string, string>();

// Frida names an address "name+0x12" on Android, and "0x12" in a module without a symbol for it.
const TRAILING_OFFSET = /(^|\+)0x([0-9a-f]+)$/;

// A call that never returns, e.g. of exit(), can be the last instruction of its function. Its return address is then the
// start of the next function, so the symbol is looked up at the byte before it, which is part of the call.
export function formatNativeFrame(returnAddress: NativePointer): string {
  const key = returnAddress.toString();
  let frame = symbolCache.get(key);
  if (frame === undefined) {
    const { name, moduleName } = DebugSymbol.fromAddress(returnAddress.sub(1));
    const symbol = name?.replace(TRAILING_OFFSET, (_, prefix: string, offset: string) => `${prefix}0x${(parseInt(offset, 16) + 1).toString(16)}`);
    frame = `${symbol ?? returnAddress} (${moduleName}:${returnAddress})`;
    if (symbolCache.size >= MAX_CACHED_SYMBOLS) symbolCache.clear();
    symbolCache.set(key, frame);
  }
  return frame;
}

// On Linux/Android arm64 with Frida >= 17.24.0, libunwind's elfxx.c treats DT_HASH, DT_SYMTAB and DT_STRTAB as raw
// file offsets when unwinding AArch64 frames without .eh_frame, causing SIGSEGV on ART .oat files whose NOBITS
// segments shift those virtual addresses past their file offsets.
export function requiresFuzzyBacktracer(
  platform: Platform = Process.platform,
  arch: Architecture = Process.arch,
  fridaVersion: string = Frida.version,
): boolean {
  if (platform !== "linux" || arch !== "arm64") return false;
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(fridaVersion);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 17 || (major === 17 && minor >= 24);
}

const forceFuzzyBacktracer = requiresFuzzyBacktracer();

// `fuzzyOnly` avoids Backtracer.ACCURATE, which takes the linker lock via dl_iterate_phdr(). The linker is checked again,
// as another thread can enter it since detectUnsafeContext(), e.g. while the Java stack is captured.
export function nativeStackFrames(ctx: CpuContext, limit: number, fuzzyOnly = false): string[] {
  if (limit <= 0) return [];
  try {
    // GumFuzzyBacktracer on arm64 pushes lr before checking `depth == limit`, so limit=1 misses the check and walks
    // the full stack; request at least 2 from FUZZY and slice to `limit`.
    let frames = fuzzyOnly || forceFuzzyBacktracer || isLinkerBusy() ? [] : backtrace(ctx, { backtracer: Backtracer.ACCURATE, limit });
    if (frames.length === 0) frames = backtrace(ctx, { backtracer: Backtracer.FUZZY, limit: Math.max(limit, 2) });
    return frames.slice(0, limit).map(formatNativeFrame);
  } catch (_) {
    return [];
  }
}

// Maximum Frida/libffi detour frames above the real caller inside a NativeCallback.
const SWIZZLE_DETOUR_FRAMES = 16;

// The caller of a swizzled method and the frames above it, without Frida's detour frames (addresses outside loaded modules).
export function swizzledStackFrames(limit: number): string[] {
  try {
    const fetchLimit = limit + SWIZZLE_DETOUR_FRAMES;
    let raw = forceFuzzyBacktracer ? [] : backtrace(undefined, { backtracer: Backtracer.ACCURATE, limit: fetchLimit });
    if (raw.length === 0) raw = backtrace(undefined, { backtracer: Backtracer.FUZZY, limit: fetchLimit });
    const modules = moduleRegistry.moduleMap();
    const caller = raw.findIndex((address) => modules.has(address));
    return caller === -1 ? [] : raw.slice(caller, caller + limit).map(formatNativeFrame);
  } catch (_) {
    return [];
  }
}
