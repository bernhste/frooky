import { UnsafeContext } from "../shared/platformStackTrace";

// Detects calls in which building a stack trace can crash or hang the app. Hooks run on the app's thread and
// stack, so the checks are per call and cheap.

// what a stack walk, symbolizing and the JS engine's own frames need, with headroom
const LOW_STACK_BYTES = 64 * 1024;

let targetReady = false;

export function markTargetReady(): void {
  targetReady = true;
}

// The first reason the current call is unsafe for a stack trace, or undefined. `ctx` is an Interceptor callback's
// `this.context`; without it (Java hooks) the stack headroom isn't checked.
export function detectUnsafeContext(ctx?: CpuContext): UnsafeContext | undefined {
  if (isOnSignalStack(ctx)) return "signal-stack";
  const tid = Process.getCurrentThreadId();
  // A thread inside the linker holds its lock, which is recursive, so its own stack walks don't wait for it. No other
  // thread enters the linker meanwhile: watchLinker()'s callbacks need the JS lock this call holds, and they run before
  // the linker takes its own lock.
  if (linkerDepth.size > 0 && !linkerDepth.has(tid)) return "linker-busy";
  if (ctx && hasLowStack(tid, ctx.sp)) return "low-stack";
  if (!targetReady) return "before-ready";
  return undefined;
}

const isDarwin = Process.platform === "darwin";

// A function of the C library: libc.so's on Android; on iOS libSystem's, which spreads them over libsystem_*.dylib
function findLibcFunction(name: string): NativePointer | null {
  if (isDarwin) return Module.findGlobalExportByName(name);
  return Process.findModuleByName("libc.so")?.findExportByName(name) ?? null;
}

// stack_t: `ss_sp`, then Linux has `int ss_flags` and `size_t ss_size`, Darwin `size_t ss_size` and `int ss_flags`
const SS_SIZE_OFFSET = isDarwin ? Process.pointerSize : Process.pointerSize * 2;
const SS_FLAGS_OFFSET = isDarwin ? Process.pointerSize * 2 : Process.pointerSize;

let sigaltstackFn: NativeFunction<number, [NativePointer, NativePointer]> | null = null;
let sigaltstackResolved = false;
// Pooled 32-byte `stack_t` output buffers; each call pops its own before releasing the JS lock in sigaltstack().
const MAX_OSS_POOL_SIZE = 32;
const ossBufferPool: NativePointer[] = [];

// Whether the current thread runs on an alternate signal stack (`sigaltstack`)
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
      // SS_ONSTACK = 1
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

// dlopen()/dlclose() calls in progress, by thread id
const linkerDepth = new Map<number, number>();
let watchingLinker = false;

// Counts a dlopen()/dlclose() call of thread `tid` until leaveLinker(), see watchLinker()
export function enterLinker(tid: number): void {
  linkerDepth.set(tid, (linkerDepth.get(tid) ?? 0) + 1);
}

export function leaveLinker(tid: number): void {
  const depth = (linkerDepth.get(tid) ?? 1) - 1;
  if (depth > 0) linkerDepth.set(tid, depth);
  else linkerDepth.delete(tid);
}

// Tracks which threads are inside dlopen()/dlclose(). Hooks the linker's entry points, which run before it takes
// its lock, so the callbacks never wait for the JS lock while holding the linker's.
// iOS needs no watch: dyld's dlopen()/dlclose() keep its API lock while they run the add-image callbacks (Frida's
// module observer) and initializers, but no stack trace waits for that lock while holding the JS lock. Gum's Darwin
// accurate backtracer only follows frame pointers (gumdarwinbacktracer.c), and DebugSymbol.fromAddress(), whose
// CoreSymbolication symbolicator can call dlopen(), releases the JS lock while it runs (gumquicksymbol.c).
export function watchLinker(): void {
  if (watchingLinker || Process.platform !== "linux") return;
  watchingLinker = true;
  const linker = Process.findModuleByName("linker64");
  if (!linker) return;
  // libdl's dlopen(), android_dlopen_ext() and dlclose() call these; System.loadLibrary() goes through android_dlopen_ext()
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

// stack bounds by thread id, see stackBounds()
const MAX_CACHED_THREADS = 4096;
const stackBoundsCache = new Map<number, StackBounds | null>();
// reads the current thread's stack from the C library, see threadStackReader()
let readThreadStack: (() => StackBounds | null) | null | undefined;

function hasLowStack(tid: number, sp: NativePointer): boolean {
  let bounds = stackBoundsCache.get(tid);
  // a thread id reused by a new thread has another stack
  if (bounds === undefined || (bounds !== null && (sp.compare(bounds.low) < 0 || sp.compare(bounds.high) >= 0))) {
    bounds = stackBounds();
    if (stackBoundsCache.size >= MAX_CACHED_THREADS) stackBoundsCache.clear();
    stackBoundsCache.set(tid, bounds);
  }
  // unknown bounds, or `sp` not on the thread's stack (e.g. a coroutine's): not counted as low
  if (bounds === null || sp.compare(bounds.low) < 0 || sp.compare(bounds.high) >= 0) return false;
  // stacks grow down
  return sp.sub(bounds.low).compare(ptr(LOW_STACK_BYTES)) < 0;
}

// The current thread's stack as the C library reports it, or null if it can't. Android: pthread_getattr_np(), which
// counts the guard pages below the stack as stack. iOS: pthread_get_stackaddr_np(), the top of the stack, and
// pthread_get_stacksize_np().
function threadStackReader(): (() => StackBounds | null) | null {
  const self = findLibcFunction("pthread_self");
  if (!self) return null;
  const pthreadSelf = new NativeFunction(self, "pointer", []);
  if (isDarwin) {
    const stackAddr = findLibcFunction("pthread_get_stackaddr_np");
    const stackSize = findLibcFunction("pthread_get_stacksize_np");
    if (!stackAddr || !stackSize) return null;
    const getStackAddr = new NativeFunction(stackAddr, "pointer", ["pointer"]);
    // size_t, read as a pointer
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
    // pthread_attr_t is 56 bytes on 64-bit bionic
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

// The current thread's usable stack without the guard pages, or null if it's unknown
export function stackBounds(): StackBounds | null {
  if (readThreadStack === undefined) readThreadStack = threadStackReader();
  if (!readThreadStack) return null;
  try {
    const stack = readThreadStack();
    if (!stack) return null;
    let { low } = stack;
    const { high } = stack;
    // e.g. 20KB of guard pages on Android 15 x86_64
    for (
      let range = Process.findRangeByAddress(low);
      range !== null && range.protection === "---" && low.compare(high) < 0;
      range = Process.findRangeByAddress(low)
    ) {
      low = range.base.add(range.size);
    }
    return { low, high };
  } catch (_) {
    return null;
  }
}
