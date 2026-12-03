import Java from "frida-java-bridge";
import { getApi, getArtMethodSpec, getArtThreadFromEnv, makeArtClassVisitor, withRunnableArtThread } from "frida-java-bridge/lib/android.js";
import { logger } from "../shared/logger";

declare module "frida-java-bridge/lib/android.js" {
  // the ArtMethod layout frida-java-bridge detects once and uses for every hook, offsets in bytes
  export function getArtMethodSpec(vm: Java.VM): { size: number; offset: { jniCode: number; quickCode: number; accessFlags: number } };
  export function getArtThreadFromEnv(env: Java.Env): NativePointer;
  export function withRunnableArtThread(vm: Java.VM, env: Java.Env, fn: (thread: NativePointer) => void): void;
  export function makeArtClassVisitor(visit: (klass: NativePointer) => boolean): unknown;
}

// Adjustments frooky makes to frida-java-bridge 7.1.0 for some Android versions:
// 1. Android 16: hooking an intrinsic or a precompiled boot image method overflows the stack (repairAccessFlags)
// 2. Android 12 and 13: hooks on a class that isn't initialized yet miss calls (initializeClass)
// 3. Android 12 and 12L: a hook installed while a GC runs crashes the app (awaitGcInstrumentation)
// 4. Android (7.1.0+): hooking methods that share a quickCode entrypoint double-patches and corrupts it on revert
//    (installJavaHook / revertJavaHook)
// 5. Android (ART): Java.enumerateLoadedClassesSync() calls Class.getName() inside ClassLinker::VisitClasses() while
//    holding classloader_classes_lock_, deadlocking with DefineClass + MarkCompact GC SuspendAll
//    (enumerateLoadedClassNames)
// Remove an adjustment once a newer bridge version no longer needs it. They depend on the bridge's internals (the
// `_m` mangler, the memoized ArtMethod spec, its API table), so package.json pins the version: when upgrading,
// run javaBridgeWorkarounds.test.ts on Android 15, 16 and 17, and the integration test
// test_constructors_and_static_methods on Android 12 and 13.
// Issue 3's test covers the wait for a running GC, not the crash: check its repro on Android 12.

// ArtMethod access flags, used by issue 1
const kAccNative = 0x0100;
// above these bits, an intrinsic's access flags hold its intrinsic ordinal, e.g. 0xb7280009 of Integer.valueOf(int)
const ACCESS_FLAGS_MASK = 0xffff;

// =====================================================================================================================
// Issue 1 - Android 16: hooking an intrinsic or a precompiled boot image method overflows the stack
// =====================================================================================================================

const kAccPreCompiled = 0x00800000; // also kAccPreviouslyWarm, set on boot image methods
const kAccCompileDontBother = 0x02000000;
const kAccIntrinsic = 0x80000000;
const kAccPublicApi = 0x10000000; // hidden API list of JDK methods such as Integer.valueOf()
// their native methods are signature polymorphic, e.g. MethodHandle.invokeExact(): ART dispatches them by their
// intrinsic, so they must stay intrinsics
const SIGNATURE_POLYMORPHIC_CLASSES = new Set(["java.lang.invoke.MethodHandle", "java.lang.invoke.VarHandle"]);

// frida-java-bridge's ArtMethodMangler, kept as `_m` on the replacement implementation
type ArtQuickCodeInterceptor = { quickCodeAddress: NativePointer };
type ArtMethodMangler = {
  hookedMethodId?: NativePointer;
  replacementMethodId?: NativePointer;
  originalMethod?: { accessFlags: number; quickCode?: NativePointer };
  interceptor?: ArtQuickCodeInterceptor | null;
};

// Issue: hooking an intrinsic or a precompiled boot image method crashes the app with a stack overflow on Android 16.
//
// Repro (Android 16 arm64 emulator, com.google.android.dialer): hook Integer.valueOf(int) and String.equals(Object)
// with `m.implementation = function (...args) { return m.call(this, ...args); }`. Within seconds: SIGSEGV, "stack
// pointer is not in a rw map; likely due to stack overflow", in frida-agent frames.
//
// How it happens: a hook runs through a native copy of the ArtMethod (the replacement), and a call of the original
// goes through only while the caller's frame is the generic JNI trampoline's frame of that copy.
// - The copy has the original's runtime flags plus kAccCompileDontBother, e.g. 0xb7280009 -> 0xb7000109 for
//   Integer.valueOf(int). Android 16's ART ignores kAccCompileDontBother for intrinsics and with kAccPreCompiled set,
//   so the JIT compiles a JNI stub for the copy. Its frame isn't the trampoline's frame, so each call of the original
//   runs the hook again until the stack overflows.
// - Hooking clears and sets runtime flags of the original (0xb7280009 -> 0xb7200009). In an intrinsic these bits
//   hold the intrinsic ordinal, so ART runs another intrinsic's code for it.
//
// frooky runs into this because a hook file can hook any method, including JDK intrinsics such as String.equals()
// that the app and the framework call all the time.
//
// Fix: the copy gets only the low access flags plus kAccCompileDontBother, without kAccIntrinsic, its ordinal and
// kAccPreCompiled. A hooked intrinsic becomes a plain public API method with kAccCompileDontBother, as ART would
// still compile an intrinsic and code compiled afterwards would inline it, both skipping the hook. Unhooking
// restores its flags. The signature polymorphic methods of MethodHandle and VarHandle are left alone. Call after
// setting `implementation`.
// `target`: e.g. `java.lang.Integer.reverse`, for messages
export function repairAccessFlags(method: Java.Method, target: string): void {
  const mangler = (method.implementation as { _m?: ArtMethodMangler } | null)?._m;
  const { hookedMethodId, replacementMethodId, originalMethod } = mangler ?? {};
  if (!hookedMethodId || !replacementMethodId || !originalMethod) return;
  const originalFlags = originalMethod.accessFlags >>> 0;
  if ((originalFlags & kAccNative) !== 0 && SIGNATURE_POLYMORPHIC_CLASSES.has(method.holder.$className)) {
    logger.debug(`Kept the access flags of ${target}: signature polymorphic`);
    return;
  }
  const accessFlagsOffset = getArtMethodSpec(Java.vm).offset.accessFlags;
  const replacementFlags = replacementMethodId.add(accessFlagsOffset);
  const flags = replacementFlags.readU32() >>> 0;
  if ((flags & kAccNative) === 0) {
    logger.debug(`Unexpected ArtMethod layout of the replacement of ${target}`);
    return;
  }
  const isIntrinsic = (originalFlags & kAccIntrinsic) !== 0;
  const runtimeFlags = isIntrinsic ? flags & ACCESS_FLAGS_MASK : flags & ~kAccPreCompiled;
  const repairedFlags = (runtimeFlags | kAccCompileDontBother) >>> 0;
  if (repairedFlags !== flags) {
    replacementFlags.writeU32(repairedFlags);
    logger.debug(`Access flags of the replacement of ${target}: 0x${flags.toString(16)} -> 0x${repairedFlags.toString(16)}`);
  }
  if (isIntrinsic) {
    const hookedFlags = ((originalFlags & ACCESS_FLAGS_MASK) | kAccPublicApi | kAccCompileDontBother) >>> 0;
    hookedMethodId.add(accessFlagsOffset).writeU32(hookedFlags);
    logger.debug(`Access flags of the intrinsic ${target}: 0x${originalFlags.toString(16)} -> 0x${hookedFlags.toString(16)}`);
  }
}

// =====================================================================================================================
// Issue 2 - Android 12 and 13: hooks on a class that isn't initialized yet miss calls
// =====================================================================================================================

// the API levels of Android 12, 12L and 13
const UNINITIALIZED_CLASS_API_LEVELS = { min: 31, max: 33 };

// Issue: hooks installed on a class that isn't initialized yet miss calls on Android 12 and 13.
//
// Repro (Android 12 and 13 arm64 emulators, value_passing_java.frooky.target.app): spawn it, hook
// MastgTestKt.receiveStatic(String) and Secret.<init>(String) with `m.implementation = function (...args) { return
// m.call(this, ...args); }` and press "Start" 8 times. Android 12: only the first call of receiveStatic() runs the
// hook, Secret.<init> never. Android 13: every call but the first of Secret.<init>, the one that initializes the
// class. Android 14 and 15: every call. Attached after the classes are initialized, every call on all of them.
//
// How it happens: not pinned down. ART initializes a class on its first active use, e.g. `new`, a static call or a
// static field access, and the hooks installed before miss the calls from then on, presumably because the class's
// methods get their entry points set up again.
//
// frooky runs into this on most hooks on the app's own classes: it hooks them as soon as they are found, at targetReady
// or when their class loader is created, and the app initializes them when it first uses them, often much later.
//
// Fix: initialize the class with Class.forName(name, true, loader) before its first hook. This runs its static
// initializer earlier than the app would, on frooky's thread. Does nothing for a class that is already initialized,
// e.g. most framework classes. Call before setting `implementation`.
const initializedClasses = new WeakSet<Java.Wrapper>();
let androidApiLevel: number | undefined;

function getAndroidApiLevel(): number {
  return (androidApiLevel ??= Java.use("android.os.Build$VERSION").SDK_INT.value as number);
}

export function initializeClass(method: Java.Method): void {
  const apiLevel = getAndroidApiLevel();
  if (apiLevel < UNINITIALIZED_CLASS_API_LEVELS.min || apiLevel > UNINITIALIZED_CLASS_API_LEVELS.max) return;
  const holder = method.holder;
  if (initializedClasses.has(holder)) return;
  initializedClasses.add(holder);
  const className = holder.$className;
  try {
    Java.use("java.lang.Class").forName(className, true, holder.class.getClassLoader());
    logger.debug(`${className} is initialized before hooking it`);
  } catch (e) {
    logger.warn(`Couldn't initialize ${className} before hooking it, its hooks may miss calls: ${e}`);
  }
}

// =====================================================================================================================
// Issue 3 - Android 12 and 12L: a hook installed while a GC runs crashes the app
// =====================================================================================================================

// ART's GcCause of a background collection, only used in its trace of the wait
const kGcCauseBackground = 2;
const WAIT_FOR_GC_TO_COMPLETE_SYMBOL = "_ZN3art2gc4Heap19WaitForGcToCompleteENS0_7GcCauseEPNS_6ThreadE";
// a static method of the boot image that does nothing and that nothing calls
const UNUSED_METHOD = { className: "java.lang.Compiler", name: "disable" };

let gcInstrumentationAwaited = false;

// Issue: the app crashes on the first call of a hooked method if the first hook of the process was installed while a
// GC was copying objects.
//
// Repro (Android 12 x86_64 emulator, value_passing_java.frooky.target.app): attach, intercept
// ConcurrentCopying::ProcessMarkStack() with a CModule that sleeps 300 ms on its first call, run
// `Runtime.getRuntime().gc()` on the main thread and, once inside that call, hook MastgTest.receiveBoolean(boolean)
// with `m.implementation = function (...args) { return m.call(this, ...args); }`. After the GC, the first 32-bit
// word of the hooked ArtMethod (its declaring class) has changed and the one of its replacement hasn't. Press
// "Start": SIGSEGV, fault addr 0x10 in art::interpreter::DoCall(), called from MastgTest.mastgTest().
//
// How it happens: a hook runs through a native copy of the ArtMethod (the replacement). A copying GC moves the
// method's class and updates the reference in the ArtMethod, but doesn't know the copy. The bridge updates its
// copies when ConcurrentCopying::CopyingPhase() and Heap::CollectGarbageInternal() return, with listeners it
// attaches at the first hook. A GC that is inside these functions at that moment returns without them, the copy
// keeps the reference to the class's old address, and the GC then clears that memory. The interpreter reads the
// dex cache of the copy's class from there, which is null.
//
// frooky runs into this when it attaches to an app that has just started, as ART collects garbage shortly after
// start-up: about 1 of 100 integration tests on the Android 12 and 12L emulators of the CI.
//
// Fix: before the first hook, hook and unhook a method nothing calls, which attaches the bridge's listeners, then
// wait until no GC runs with Heap::WaitForGcToComplete(). Every later GC runs through the listeners. Not limited to
// Android 12, as the bridge updates its copies the same way on every version.
export function awaitGcInstrumentation(): void {
  if (gcInstrumentationAwaited) return;
  gcInstrumentationAwaited = true;
  try {
    const method: Java.Method = Java.use(UNUSED_METHOD.className)[UNUSED_METHOD.name].overload();
    method.implementation = function () {};
    method.implementation = null;
    if (!waitForRunningGc()) {
      logger.debug("Heap::WaitForGcToComplete() of libart.so not found: a hook installed while a GC runs can crash the app");
    }
  } catch (e) {
    logger.debug(`Couldn't wait for a running GC before the first hook: ${e}`);
  }
}

// Returns once no GC runs, with Heap::WaitForGcToComplete(). False if libart.so doesn't have it.
export function waitForRunningGc(): boolean {
  const api = getApi();
  const waitForGcToComplete = Process.findModuleByName("libart.so")?.findExportByName(WAIT_FOR_GC_TO_COMPLETE_SYMBOL);
  if (api === null || !api.artHeap || !waitForGcToComplete) return false;
  // the default scheduling lets other threads run JS meanwhile, e.g. a native hook the GC thread runs into
  const wait = new NativeFunction(waitForGcToComplete, "int", ["pointer", "int", "pointer"]);
  Java.vm.perform(() => wait(api.artHeap, kGcCauseBackground, getArtThreadFromEnv(Java.vm.getEnv())));
  return true;
}

// =====================================================================================================================
// Issue 4 - frida-java-bridge 7.1.0+: shared quickCode entrypoints are double-patched and corrupted on revert
// =====================================================================================================================

type SharedQuickCodeEntry = { interceptor: ArtQuickCodeInterceptor; refCount: number };
type ArtClassLinkerTrampolines = { quickGenericJniTrampoline?: NativePointer; quickToInterpreterBridgeTrampoline?: NativePointer };

// Active ArtQuickCodeInterceptors by quickCode address, and the key each tracked ArtMethodMangler holds a reference to.
const sharedQuickCodeInterceptors = new Map<string, SharedQuickCodeEntry>();
const sharedQuickCodeKeys = new WeakMap<ArtMethodMangler, string>();

function manglerOf(method: Java.Method): ArtMethodMangler | undefined {
  return (method.implementation as { _m?: ArtMethodMangler } | null)?._m;
}

// Issue: hooking two methods whose ArtMethods share the same AOT quickCode address (e.g. a deduplicated
// art_jni_trampoline in boot.oat) and reverting them out of order corrupts the trampoline prologue and crashes
// any later call through it with SIGSEGV/SIGBUS (frida-packages/frida-java-bridge#426).
//
// How it happens: ArtMethodMangler.replace() creates a fresh ArtQuickCodeInterceptor(quickCode) for every hooked
// method with no deduplication by quickCodeAddress. Patching an already-patched prologue saves the first hook's
// jump bytes as the second hook's overwrittenPrologue; reverting the first hook before the second writes those
// stale jump bytes back over the restored original instructions.
//
// Fix: refcount ArtQuickCodeInterceptor per quickCodeAddress. Before hooking a second method sharing an active
// quickCode, temporarily swap its ArtMethod quickCode to ART's generic entrypoint (which is already hooked by
// frida-java-bridge and skips ArtQuickCodeInterceptor creation), then restore quickCode on both originalMethod
// and the ArtMethod so it dispatches through the shared interceptor. On revert, clear mangler.interceptor until
// the last user of that quickCode reverts, then hand the shared interceptor to that revert to deactivate once.
export function installJavaHook(method: Java.Method, implementation: Java.MethodImplementation): void {
  if (method.implementation !== null) revertJavaHook(method);

  const api = getApi() as ({ flavor?: string; artClassLinker?: ArtClassLinkerTrampolines } & Record<string, unknown>) | null;
  const spec = getArtMethodSpec(Java.vm);
  const quickCodeOffset = spec.offset.quickCode;
  const artMethod = method.handle;
  // skip Dalvik, missing offsets or opaque jmethodIDs (odd pointers)
  if (!api || api.flavor !== "art" || quickCodeOffset === undefined || !artMethod.and(1).isNull()) {
    method.implementation = implementation;
    return;
  }

  const quickCodeSlot = artMethod.add(quickCodeOffset);
  const realQuickCode = quickCodeSlot.readPointer();
  const key = realQuickCode.toString();
  const existing = sharedQuickCodeInterceptors.get(key);

  if (existing) {
    const flags = artMethod.add(spec.offset.accessFlags).readU32() >>> 0;
    const tempEntrypoint =
      (flags & kAccNative) !== 0 ? api.artClassLinker?.quickGenericJniTrampoline : api.artClassLinker?.quickToInterpreterBridgeTrampoline;
    if (tempEntrypoint && !tempEntrypoint.isNull()) {
      // Valid ART generic entrypoint for this method: skips creating a duplicate ArtQuickCodeInterceptor while
      // still dispatching any concurrent call safely through ART's hooked generic trampoline.
      quickCodeSlot.writePointer(tempEntrypoint);
      try {
        method.implementation = implementation;
      } catch (e) {
        quickCodeSlot.writePointer(realQuickCode);
        throw e;
      }
      const mangler = manglerOf(method);
      if (mangler?.originalMethod) mangler.originalMethod.quickCode = realQuickCode;
      quickCodeSlot.writePointer(realQuickCode);
      if (mangler) {
        existing.refCount++;
        sharedQuickCodeKeys.set(mangler, key);
      }
      return;
    }
  }

  method.implementation = implementation;
  const mangler = manglerOf(method);
  const interceptor = mangler?.interceptor;
  if (mangler && interceptor) {
    const interceptorKey = interceptor.quickCodeAddress.toString();
    const tracked = sharedQuickCodeInterceptors.get(interceptorKey);
    if (tracked) {
      tracked.refCount++;
    } else {
      sharedQuickCodeInterceptors.set(interceptorKey, { interceptor, refCount: 1 });
    }
    sharedQuickCodeKeys.set(mangler, interceptorKey);
  }
}

export function revertJavaHook(method: Java.Method): void {
  const mangler = manglerOf(method);
  const key = mangler ? sharedQuickCodeKeys.get(mangler) : undefined;
  if (mangler && key !== undefined) {
    sharedQuickCodeKeys.delete(mangler);
    const entry = sharedQuickCodeInterceptors.get(key);
    if (entry) {
      entry.refCount--;
      if (entry.refCount > 0) {
        mangler.interceptor = null;
      } else {
        sharedQuickCodeInterceptors.delete(key);
        mangler.interceptor = entry.interceptor;
      }
    }
  }
  method.implementation = null;
}

// =====================================================================================================================
// Issue 5 - ART: Java.enumerateLoadedClassesSync() deadlocks with DefineClass + MarkCompact GC SuspendAll
// =====================================================================================================================

const STD_STRING_SIZE = 3 * Process.pointerSize;
const STD_STRING_DESTRUCTOR_SYMBOL = "_ZNSt3__112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEED1Ev";

const PRIMITIVE_DESCRIPTORS: Record<string, string> = {
  Z: "boolean",
  B: "byte",
  C: "char",
  S: "short",
  I: "int",
  J: "long",
  F: "float",
  D: "double",
  V: "void",
};

// Converts an ART JNI class descriptor (e.g. `Ljava/util/zip/CRC32;`, `[Ljava/lang/String;`, `I`)
// into the format returned by `java.lang.Class.getName()`.
export function descriptorToClassName(descriptor: string): string {
  if (descriptor.startsWith("L") && descriptor.endsWith(";")) {
    return descriptor.slice(1, -1).replace(/\//g, ".");
  }
  if (descriptor.startsWith("[")) {
    return descriptor.replace(/\//g, ".");
  }
  return PRIMITIVE_DESCRIPTORS[descriptor] ?? descriptor;
}

let cachedGetDescriptor: NativeFunction<NativePointer, [NativePointer, NativePointer]> | null | undefined;
let cachedStdStringDestructor: NativeFunction<void, [NativePointer]> | null | undefined;

function getStdStringDestructor(): NativeFunction<void, [NativePointer]> | null {
  if (cachedStdStringDestructor !== undefined) return cachedStdStringDestructor;
  const symbol =
    Process.findModuleByName("libart.so")?.findExportByName(STD_STRING_DESTRUCTOR_SYMBOL) ??
    Process.findModuleByName("libc++.so")?.findExportByName(STD_STRING_DESTRUCTOR_SYMBOL) ??
    null;
  cachedStdStringDestructor = symbol ? new NativeFunction(symbol, "void", ["pointer"]) : null;
  return cachedStdStringDestructor;
}

type ArtClassEnumApi = {
  flavor?: string;
  artClassLinker?: { address: NativePointer };
  "art::ClassLinker::VisitClasses"?: (classLinker: NativePointer, visitor: unknown) => void;
  "art::mirror::Class::GetDescriptor"?: NativePointer;
  $delete?: (ptr: NativePointer) => void;
};

// Issue: Java.enumerateLoadedClassesSync() deadlocks or triggers a 2 s `SuspendAll timeout` SIGABRT on Android 15
// (userfaultfd MarkCompact GC).
//
// How it happens: frida-java-bridge's _enumerateLoadedClassesArt() calls env.getClassName(handle) ->
// java.lang.Class.getName() inside art::ClassLinker::VisitClasses() while holding `classloader_classes_lock_`.
// Class.getName() can hit a GC suspend point while holding that lock; another thread calling ClassLinker::DefineClass()
// blocks on `classloader_classes_lock_` in Runnable state, and HeapTaskDaemon's SuspendAll() times out waiting for it.
//
// Fix: read each class's descriptor natively with art::mirror::Class::GetDescriptor(std::string*) inside VisitClasses().
// GetDescriptor() is pure C++ requiring only the shared mutator lock: it never calls Java, allocates no JNI references
// (avoiding the 51200 global-ref table limit too), and never hits a GC suspend checkpoint. Falls back to
// Java.enumerateLoadedClassesSync() if the ART symbol is unavailable.
export function enumerateLoadedClassNames(): string[] {
  const api = getApi() as ArtClassEnumApi | null;
  const visitClasses = api?.["art::ClassLinker::VisitClasses"];
  const classLinker = api?.artClassLinker?.address;
  const getDescriptorAddr = api?.["art::mirror::Class::GetDescriptor"];
  if (!api || api.flavor !== "art" || !visitClasses || !classLinker || !getDescriptorAddr) {
    return Java.enumerateLoadedClassesSync();
  }

  cachedGetDescriptor ??= new NativeFunction(getDescriptorAddr, "pointer", ["pointer", "pointer"]);
  const getDescriptor = cachedGetDescriptor;
  const names: string[] = [];
  // Zero-initialized 3-pointer buffer is a valid empty libc++ std::string; reused across array/proxy classes.
  const storage = Memory.alloc(STD_STRING_SIZE);
  try {
    Java.vm.perform(() => {
      const env = Java.vm.getEnv();
      withRunnableArtThread(Java.vm, env, () => {
        const visitor = makeArtClassVisitor((klass) => {
          const descPtr = getDescriptor(klass, storage);
          if (!descPtr.isNull()) {
            const desc = descPtr.readUtf8String();
            if (desc) names.push(descriptorToClassName(desc));
          }
          return true;
        });
        visitClasses(classLinker, visitor);
      });
    });
  } finally {
    const destructor = getStdStringDestructor();
    if (destructor) {
      destructor(storage);
    } else if ((storage.readU8() & 1) !== 0 && api.$delete) {
      api.$delete(storage.add(2 * Process.pointerSize).readPointer());
    }
  }
  return names;
}
