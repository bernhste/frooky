import { moduleRegistry } from "./moduleRegistry";

// Frida 17 accepts { backtracer, limit } (not in @types/frida-gum yet).
type BacktraceWithOptions = (context: CpuContext | undefined, options: { backtracer: Backtracer; limit: number }) => NativePointer[];
const backtrace = Thread.backtrace as unknown as BacktraceWithOptions;

// DebugSymbol.fromAddress() takes ~35 us per frame and return addresses recur.
const MAX_CACHED_SYMBOLS = 10_000;
const symbolCache = new Map<string, string>();

export function formatNativeFrame(address: NativePointer): string {
  const key = address.toString();
  let frame = symbolCache.get(key);
  if (frame === undefined) {
    const sym = DebugSymbol.fromAddress(address);
    frame = `${sym.name ?? address} (${sym.moduleName}:${sym.address})`;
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

// `fuzzyOnly` avoids Backtracer.ACCURATE, which takes the linker lock via dl_iterate_phdr().
export function nativeStackFrames(ctx: CpuContext, limit: number, fuzzyOnly = false): string[] {
  if (limit <= 0) return [];
  try {
    // GumFuzzyBacktracer on arm64 pushes lr before checking `depth == limit`, so limit=1 misses the check and walks
    // the full stack; request at least 2 from FUZZY and slice to `limit`.
    let frames = fuzzyOnly || forceFuzzyBacktracer ? [] : backtrace(ctx, { backtracer: Backtracer.ACCURATE, limit });
    if (frames.length === 0) frames = backtrace(ctx, { backtracer: Backtracer.FUZZY, limit: Math.max(limit, 2) });
    return frames.slice(0, limit).map(formatNativeFrame);
  } catch (_) {
    return [];
  }
}

// Maximum Frida/libffi detour frames above the real caller inside a NativeCallback.
const SWIZZLE_DETOUR_FRAMES = 16;

export type SwizzledBacktrace = {
  returnAddress?: NativePointer;
  rawFrames: NativePointer[];
};

// Skips Frida detour frames (addresses outside loaded modules) and defers symbolization until callerFilter passes.
export function swizzledCaller(limit: number): SwizzledBacktrace {
  try {
    const fetchLimit = Math.max(limit, 1) + SWIZZLE_DETOUR_FRAMES;
    let raw = forceFuzzyBacktracer ? [] : backtrace(undefined, { backtracer: Backtracer.ACCURATE, limit: fetchLimit });
    if (raw.length === 0) raw = backtrace(undefined, { backtracer: Backtracer.FUZZY, limit: fetchLimit });
    const modules = moduleRegistry.moduleMap();
    let firstCaller = -1;
    for (let i = 0; i < raw.length; i++) {
      if (modules.has(raw[i])) {
        firstCaller = i;
        break;
      }
    }
    if (firstCaller === -1) return { rawFrames: [] };
    return {
      returnAddress: raw[firstCaller],
      rawFrames: limit > 0 ? raw.slice(firstCaller, firstCaller + limit) : [],
    };
  } catch (_) {
    return { rawFrames: [] };
  }
}

export function symbolizeSwizzledFrames(rawFrames: NativePointer[], limit: number): string[] {
  const count = Math.min(rawFrames.length, limit);
  const frames: string[] = new Array(count);
  for (let i = 0; i < count; i++) frames[i] = formatNativeFrame(rawFrames[i]);
  return frames;
}

export function swizzledCallerAndFrames(limit: number): { returnAddress?: NativePointer; frames: string[] } {
  const { returnAddress, rawFrames } = swizzledCaller(limit);
  return { returnAddress, frames: limit > 0 ? symbolizeSwizzledFrames(rawFrames, limit) : [] };
}
