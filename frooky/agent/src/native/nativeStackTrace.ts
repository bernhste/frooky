// Native (C/C++) stack frames, the platform-independent part of a stack trace: each platform's
// PlatformStackTrace adds the frames of its managed runtime (e.g. Java on Android) to these.

// Frida 17 takes an options object with a limit, which stops the stack walk early (not in @types/frida-gum yet)
type BacktraceWithOptions = (context: CpuContext | undefined, options: { backtracer: Backtracer; limit: number }) => NativePointer[];
const backtrace = Thread.backtrace as unknown as BacktraceWithOptions;

// DebugSymbol.fromAddress() takes ~35 us per frame, and the same return addresses recur
const MAX_CACHED_SYMBOLS = 10_000;
const symbolCache = new Map<string, string>();

function formatNativeFrame(address: NativePointer): string {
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

// Up to `limit` native frames at `ctx` (an Interceptor callback's `this.context`), innermost first. `fuzzyOnly` skips the
// accurate backtracer, which needs the linker's lock (dl_iterate_phdr()) for return addresses it hasn't unwound before.
export function nativeStackFrames(ctx: CpuContext, limit: number, fuzzyOnly = false): string[] {
  try {
    // FUZZY also returns stack values that only look like return addresses, so it's only the fallback for
    // code without unwind information (or where libunwind's AArch64 unwinder crashes on ART .oat files)
    let frames = fuzzyOnly || forceFuzzyBacktracer ? [] : backtrace(ctx, { backtracer: Backtracer.ACCURATE, limit });
    if (frames.length === 0) frames = backtrace(ctx, { backtracer: Backtracer.FUZZY, limit });
    return frames.map(formatNativeFrame);
  } catch (_) {
    return [];
  }
}

// Maximum Frida/libffi detour frames above the real caller inside a NativeCallback
const SWIZZLE_DETOUR_FRAMES = 16;

// Cached module map for fast O(log M) detour-frame filtering; invalidated when modules load or unload
let swizzleModuleMap: ModuleMap | undefined;
let swizzleModuleMapDirty = false;
let swizzleModuleObserver: ModuleObserver | undefined;

function getSwizzleModuleMap(): ModuleMap {
  if (!swizzleModuleMap) {
    swizzleModuleMap = new ModuleMap();
    swizzleModuleObserver = Process.attachModuleObserver({
      onAdded: () => {
        swizzleModuleMapDirty = true;
      },
      onRemoved: () => {
        swizzleModuleMapDirty = true;
      },
    });
    // attaching reports already-loaded modules, which the freshly created ModuleMap already has
    swizzleModuleMapDirty = false;
    void swizzleModuleObserver;
  } else if (swizzleModuleMapDirty) {
    swizzleModuleMap.update();
    swizzleModuleMapDirty = false;
  }
  return swizzleModuleMap;
}

export type SwizzledBacktrace = {
  returnAddress?: NativePointer;
  // raw frames starting at `returnAddress`, symbolized on demand via symbolizeSwizzledFrames()
  rawFrames: NativePointer[];
};

// Unwinds from inside a NativeCallback, skipping Frida's internal detour frames (addresses not in any loaded module),
// without symbolizing frames yet so callers can check a callerFilter first.
export function swizzledCaller(limit: number): SwizzledBacktrace {
  try {
    const fetchLimit = Math.max(limit, 1) + SWIZZLE_DETOUR_FRAMES;
    let raw = forceFuzzyBacktracer ? [] : backtrace(undefined, { backtracer: Backtracer.ACCURATE, limit: fetchLimit });
    if (raw.length === 0) raw = backtrace(undefined, { backtracer: Backtracer.FUZZY, limit: fetchLimit });
    const modules = getSwizzleModuleMap();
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

// Unwinds from inside a NativeCallback, skipping Frida's internal detour frames (addresses not in any loaded module),
// and returns the direct caller's return address plus up to `limit` native stack frames.
export function swizzledCallerAndFrames(limit: number): { returnAddress?: NativePointer; frames: string[] } {
  const { returnAddress, rawFrames } = swizzledCaller(limit);
  return { returnAddress, frames: limit > 0 ? symbolizeSwizzledFrames(rawFrames, limit) : [] };
}
