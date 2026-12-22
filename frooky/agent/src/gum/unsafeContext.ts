import type { Readiness } from "../shared/platform";
import { CURRENT_PLATFORM, ImmediateReadiness } from "../shared/platform";
import type { UnsafeContext } from "../shared/platformStackTrace";

// Headroom for stack walking, symbolization, and JS engine frames.
const LOW_STACK_BYTES = 64 * 1024;

// More than the guard pages below a thread's stack take. Looking them up with Process.findRangeByAddress() takes 1-2 ms.
const MAX_GUARD_BYTES = 256 * 1024;

let currentReadiness: Readiness = ImmediateReadiness;

export function setReadiness(readiness: Readiness): void {
  currentReadiness = readiness;
}

export function detectUnsafeContext(ctx?: CpuContext): UnsafeContext | undefined {
  if (isOnSignalStack(ctx)) return "signal-stack";
  if (isLinkerBusy()) return "linker-busy";
  if (ctx && hasLowStack(Process.getCurrentThreadId(), ctx.sp)) return "low-stack";
  if (!currentReadiness.isReady) return "before-ready";
  return undefined;
}

const isIos = CURRENT_PLATFORM === "ios";

// iOS spreads libSystem functions across libsystem_*.dylib, so use global export lookup.
export function findLibcFunction(name: string): NativePointer | null {
  if (isIos) return Module.findGlobalExportByName(name);
  return Process.findModuleByName("libc.so")?.findExportByName(name) ?? null;
}

// stack_t layout: ss_sp, then (ss_flags, ss_size) on Linux vs (ss_size, ss_flags) on Darwin.
const SS_SIZE_OFFSET = isIos ? Process.pointerSize : Process.pointerSize * 2;
const SS_FLAGS_OFFSET = isIos ? Process.pointerSize * 2 : Process.pointerSize;

let sigaltstackFn: NativeFunction<number, [NativePointer, NativePointer]> | null = null;
let sigaltstackResolved = false;
// Pooled 32-byte `stack_t` output buffers; each call pops its own before releasing the JS lock in sigaltstack().
const MAX_OSS_POOL_SIZE = 32;
const ossBufferPool: NativePointer[] = [];

export function isOnSignalStack(ctx?: CpuContext): boolean {
  if (!sigaltstackResolved) {
    sigaltstackResolved = true;
    try {
      const exportPtr = findLibcFunction("sigaltstack");
      if (exportPtr) {
        sigaltstackFn = new NativeFunction(exportPtr, "int", ["pointer", "pointer"]);
      }
    } catch (_) {
      sigaltstackFn = null;
    }
  }
  if (!sigaltstackFn) return false;
  const ossBuffer = ossBufferPool.pop() ?? Memory.alloc(32);
  try {
    if (sigaltstackFn(ptr(0), ossBuffer) === 0) {
      const flags = ossBuffer.add(SS_FLAGS_OFFSET).readInt();
      // SS_ONSTACK = 1.
      if ((flags & 1) !== 0) return true;
      if (ctx?.sp) {
        const ssSp = ossBuffer.readPointer();
        const ssSize = ossBuffer.add(SS_SIZE_OFFSET).readPointer();
        if (!ssSp.isNull() && !ssSize.isNull() && ctx.sp.compare(ssSp) >= 0 && ctx.sp.compare(ssSp.add(ssSize)) < 0) {
          return true;
        }
      }
    }
  } catch (_) {
  } finally {
    if (ossBufferPool.length < MAX_OSS_POOL_SIZE) ossBufferPool.push(ossBuffer);
  }
  return false;
}

const linkerDepth = new Map<number, number>();
let watchingLinker = false;

// A thread inside the linker holds its lock, which is recursive, so its own stack walks don't wait for it. The answer
// holds until this thread releases the JS lock, e.g. in a NativeFunction: watchLinker()'s callbacks need the JS lock, and
// they run before the linker takes its own lock.
export function isLinkerBusy(): boolean {
  return linkerDepth.size > 0 && !linkerDepth.has(Process.getCurrentThreadId());
}

export function enterLinker(tid: number): void {
  linkerDepth.set(tid, (linkerDepth.get(tid) ?? 0) + 1);
}

export function leaveLinker(tid: number): void {
  const depth = (linkerDepth.get(tid) ?? 1) - 1;
  if (depth > 0) linkerDepth.set(tid, depth);
  else linkerDepth.delete(tid);
}

// Hooks linker entry points before the linker takes its lock so callbacks never wait on the JS lock while holding it.
// Not needed on iOS: Gum's Darwin backtracer only follows frame pointers, and DebugSymbol.fromAddress() releases the JS lock.
export function watchLinker(): void {
  if (watchingLinker || CURRENT_PLATFORM !== "android") return;
  watchingLinker = true;
  const linker = Process.findModuleByName("linker64");
  if (!linker) return;
  // libdl's dlopen/android_dlopen_ext/dlclose and System.loadLibrary() all enter through these.
  for (const symbol of ["__loader_dlopen", "__loader_android_dlopen_ext", "__loader_dlclose"]) {
    const address = linker.findExportByName(symbol);
    if (!address) continue;
    try {
      Interceptor.attach(address, {
        onEnter() {
          this.linkerTid = Process.getCurrentThreadId();
          enterLinker(this.linkerTid);
        },
        onLeave() {
          leaveLinker(this.linkerTid);
        },
      });
    } catch (_) {}
  }
}

type StackBounds = { low: NativePointer; high: NativePointer };
type CachedStackBounds = StackBounds & { mayIncludeGuard: boolean };

const MAX_CACHED_THREADS = 4096;
const stackBoundsCache = new Map<number, CachedStackBounds | null>();
let readThreadStack: (() => StackBounds | null) | null | undefined;

function hasLowStack(tid: number, sp: NativePointer): boolean {
  let bounds = stackBoundsCache.get(tid);
  // Re-read bounds if a reused tid now runs on a different stack.
  if (bounds === undefined || (bounds !== null && (sp.compare(bounds.low) < 0 || sp.compare(bounds.high) >= 0))) {
    const stack = threadStack();
    bounds = stack && { ...stack, mayIncludeGuard: true };
    if (stackBoundsCache.size >= MAX_CACHED_THREADS) stackBoundsCache.clear();
    stackBoundsCache.set(tid, bounds);
  }
  // Ignore unknown bounds or foreign stacks (e.g. coroutines).
  if (bounds === null || sp.compare(bounds.low) < 0 || sp.compare(bounds.high) >= 0) return false;
  if (bounds.mayIncludeGuard) {
    if (sp.sub(bounds.low).compare(LOW_STACK_BYTES + MAX_GUARD_BYTES) >= 0) return false;
    bounds.low = skipGuardPages(bounds);
    bounds.mayIncludeGuard = false;
  }
  return sp.sub(bounds.low).compare(LOW_STACK_BYTES) < 0;
}

// On Android, pthread_getattr_np() includes guard pages below the stack.
function threadStackReader(): (() => StackBounds | null) | null {
  const self = findLibcFunction("pthread_self");
  if (!self) return null;
  const pthreadSelf = new NativeFunction(self, "pointer", []);
  if (isIos) {
    const stackAddr = findLibcFunction("pthread_get_stackaddr_np");
    const stackSize = findLibcFunction("pthread_get_stacksize_np");
    if (!stackAddr || !stackSize) return null;
    const getStackAddr = new NativeFunction(stackAddr, "pointer", ["pointer"]);
    const getStackSize = new NativeFunction(stackSize, "pointer", ["pointer"]);
    return () => {
      const thread = pthreadSelf();
      const high = getStackAddr(thread);
      return { low: high.sub(getStackSize(thread)), high };
    };
  }
  const getattr = findLibcFunction("pthread_getattr_np");
  const getstack = findLibcFunction("pthread_attr_getstack");
  const destroy = findLibcFunction("pthread_attr_destroy");
  if (!getattr || !getstack || !destroy) return null;
  const getAttr = new NativeFunction(getattr, "int", ["pointer", "pointer"]);
  const getStack = new NativeFunction(getstack, "int", ["pointer", "pointer", "pointer"]);
  const destroyAttr = new NativeFunction(destroy, "int", ["pointer"]);
  return () => {
    // pthread_attr_t is 56 bytes on 64-bit bionic.
    const attr = Memory.alloc(128);
    if (getAttr(pthreadSelf(), attr) !== 0) return null;
    try {
      const addr = Memory.alloc(Process.pointerSize);
      const size = Memory.alloc(Process.pointerSize);
      if (getStack(attr, addr, size) !== 0) return null;
      const low = addr.readPointer();
      return { low, high: low.add(size.readPointer()) };
    } finally {
      destroyAttr(attr);
    }
  };
}

function threadStack(): StackBounds | null {
  if (readThreadStack === undefined) readThreadStack = threadStackReader();
  try {
    return readThreadStack?.() ?? null;
  } catch (_) {
    return null;
  }
}

// Guard pages take e.g. 20 KB on Android 15 x86_64.
function skipGuardPages({ low, high }: StackBounds): NativePointer {
  for (
    let range = Process.findRangeByAddress(low);
    range !== null && range.protection === "---" && low.compare(high) < 0;
    range = Process.findRangeByAddress(low)
  ) {
    low = range.base.add(range.size);
  }
  return low;
}

export function stackBounds(): StackBounds | null {
  const stack = threadStack();
  return stack && { low: skipGuardPages(stack), high: stack.high };
}
