import Java from "frida-java-bridge";
import { getApi, getArtMethodSpec, getArtThreadFromEnv, makeArtClassVisitor, withRunnableArtThread } from "frida-java-bridge/lib/android.js";
// @ts-expect-error The module has no type declarations.
import Env from "frida-java-bridge/lib/env.js";
import { toFridaTypeName } from "../shared/inputParsing/inputJavaNames";
import { logger } from "../shared/logger";
import { logTypeName } from "../shared/logTypeName";

declare module "frida-java-bridge/lib/android.js" {
  export function getArtMethodSpec(vm: Java.VM): { size: number; offset: { jniCode: number; quickCode: number; accessFlags: number } };
  export function getArtThreadFromEnv(env: Java.Env): NativePointer;
  export function withRunnableArtThread(vm: Java.VM, env: Java.Env, fn: (thread: NativePointer) => void): void;
  export function makeArtClassVisitor(visit: (klass: NativePointer) => boolean): unknown;
}

// Numbered workarounds for upstream frida-java-bridge and frida-gum issues on Android ART.
// Keep each `Issue N` block self-contained (upstream file/function, root cause, and fix) for upstream PRs:
//   - Issue 1: LinearAlloc UFFD SIGBUS stolen by GumExceptor on Android 15+ MarkCompact GC
//   - Issue 2: Dangling `method.implementation` (`this._r`) when `ArtMethodMangler.replace()` throws
//   - Issue 3: Stack overflow / corrupted intrinsic ordinal when hooking intrinsics or precompiled methods on Android 16+
//   - Issue 4: Hooks installed before class initialization (`<clinit>`) missed on Android 12-13
//   - Issue 5: Crash when first hook attaches GC listeners mid-`ConcurrentCopying` cycle
//   - Issue 6: Corrupted prologue when multiple methods share one AOT `quickCode` trampoline (frida/frida-java-bridge#426)
//   - Issue 7: Deadlock in `Java.enumerateLoadedClassesSync()` with `DefineClass()` and MarkCompact GC on Android 15+
//   - Issue 8: Wrong names of array types in constructors with generic parameters
//   - Issue 9: Crash after a thread suspension while the JVMTI plugin loads on arm64

const kAccNative = 0x0100;
// Above these bits, an intrinsic's access flags store its intrinsic ordinal.
const ACCESS_FLAGS_MASK = 0xffff;
const kAccPreCompiled = 0x00800000;
const kAccCompileDontBother = 0x02000000;
const kAccIntrinsic = 0x80000000;
const kAccPublicApi = 0x10000000;
// ART dispatches signature-polymorphic native methods by intrinsic, so they must stay intrinsics.
const SIGNATURE_POLYMORPHIC_CLASSES = new Set(["java.lang.invoke.MethodHandle", "java.lang.invoke.VarHandle"]);

// frida-java-bridge's ArtMethodMangler, stored as `_m` on the replacement implementation.
type ArtQuickCodeInterceptor = { quickCodeAddress: NativePointer };
type ArtMethodMangler = {
  hookedMethodId?: NativePointer;
  replacementMethodId?: NativePointer | null;
  originalMethod?: { accessFlags?: number; quickCode?: NativePointer } | null;
  interceptor?: ArtQuickCodeInterceptor | null;
};
type ArtHookApi = {
  flavor?: string;
  vm?: NativePointer;
  artRuntime?: NativePointer;
  isUserfaultfdGcActive?: boolean;
  artClassLinker?: ArtClassLinkerTrampolines;
  "art::jni::JniIdManager::DecodeMethodId"?: (jniIdManager: NativePointer, methodId: NativePointer) => NativePointer;
};
type KnownMethodPointers = { hookedMethodId: NativePointer; replacementMethodId?: NativePointer };

const UFFD_ART_METHOD_RETRIES = 3;
const knownMethodPointers = new Map<string, KnownMethodPointers>();
let cachedJniIdManager: NativePointer | null | undefined;

function getJniIdManager(api: ArtHookApi): NativePointer | null {
  if (cachedJniIdManager !== undefined) return cachedJniIdManager;
  const { vm, artRuntime } = api;
  if (!vm || !artRuntime) return (cachedJniIdManager = null);
  const pointerSize = Process.pointerSize;
  const startOffset = pointerSize === 4 ? 200 : 384;
  const endOffset = startOffset + 100 * pointerSize;
  for (let offset = startOffset; offset !== endOffset; offset += pointerSize) {
    if (artRuntime.add(offset).readPointer().equals(vm)) {
      const manager = artRuntime.add(offset - pointerSize).readPointer();
      return (cachedJniIdManager = manager.isNull() ? null : manager);
    }
  }
  return (cachedJniIdManager = null);
}

// In debuggable apps on Android 11+, jmethodID has bit 0 set (`JniIdType::kIndices`) and decodes through JniIdManager.
export function resolveArtMethod(method: Java.Method): NativePointer | null {
  const handle = method.handle;
  if (handle.isNull()) return null;
  if (handle.and(1).isNull()) return handle;
  const known = knownMethodPointers.get(handle.toString());
  if (known) return known.hookedMethodId;
  const api = getApi() as ArtHookApi | null;
  const decodeMethodId = api?.["art::jni::JniIdManager::DecodeMethodId"];
  const jniIdManager = api ? getJniIdManager(api) : null;
  if (!decodeMethodId || !jniIdManager) return null;
  const decoded = decodeMethodId(jniIdManager, handle);
  return decoded.isNull() ? null : decoded;
}

// Retained for the process lifetime so GC never unmaps the executable page behind cachedFaultInRange.
let faultInModule: CModule | undefined;
let cachedFaultInRange: NativeFunction<number, [NativePointer, number]> | undefined;

// Return the XOR of the first and last bytes: TinyCC drops `(void) base[0]` on volatile pointers without emitting a load.
export function compileFaultInRange(): NativeFunction<number, [NativePointer, number]> {
  if (cachedFaultInRange !== undefined) return cachedFaultInRange;
  faultInModule = new CModule(`
#include <stddef.h>
#include <stdint.h>

uint8_t
fault_in_range (const volatile uint8_t * base,
                unsigned int size)
{
  if (base == NULL || size == 0)
    return 0;
  return base[0] ^ base[size - 1];
}
`);
  cachedFaultInRange = new NativeFunction(faultInModule.fault_in_range, "uint8", ["pointer", "uint"], {
    exceptions: "propagate",
    scheduling: "exclusive",
  });
  return cachedFaultInRange;
}

// Issue 1 (frida-java-bridge `lib/android.js`: `fetchArtMethod()`, `patchArtMethod()`, `cloneArtMethodInLinearAlloc()`;
// frida-gum `gumexceptor-posix.c`: `GumExceptor`):
//   Symptom: On Android 15+ (API 35+, `api.isUserfaultfdGcActive === true`), installing or reverting a Java hook while
//     a background Concurrent Mark-Compact (`MarkCompact`) GC compacts memory intermittently throws
//     `Error: access violation accessing 0x...` inside `patchArtMethod()` / `fetchArtMethod()`.
//   Root cause: Under `UFFD_FEATURE_SIGBUS`, `MarkCompact::CompactionPause()` remaps `LinearAlloc` arenas via
//     `mremap(..., MREMAP_DONTUNMAP)` so the first touch raises `SIGBUS` (`BUS_ADRERR`) for ART's `libsigchain` handler
//     (`MarkCompact::SigbusHandler` -> `ConcurrentlyProcessLinearAllocPage`) to compact and map the page on demand.
//     Both non-boot `ArtMethod`s and `CreateCalleeSaveMethod` clones cached in `linearAllocClones` live in `LinearAlloc`.
//     Because `fetchArtMethod()`, `patchArtMethod()`, and `Memory.copy()` in `cloneArtMethodInLinearAlloc()` (as well as
//     our own `ArtMethod` reads/writes) use GumJS `NativePointer` / `Memory.copy`, `GumExceptor` (`gum_exceptor_try`,
//     installed above `libsigchain`) intercepts `SIGBUS` before `libsigchain` and throws a JS access-violation error.
//   Upstream PR: In `frida-java-bridge/lib/android.js`, perform `ArtMethod` reads, writes, and copies inside
//     `artController`'s `CModule` invoked via `NativeFunction` with `{ exceptions: "propagate" }` (or inside
//     `withRunnableArtThread`, which holds shared `mutator_lock_` so `CompactionPause` cannot remap mid-patch).
function getFaultInRange(): NativeFunction<number, [NativePointer, number]> | null {
  const api = getApi() as ArtHookApi | null;
  if (!api?.isUserfaultfdGcActive) return null;
  return compileFaultInRange();
}

function recordMethodPointers(method: Java.Method, mangler: ArtMethodMangler | undefined): void {
  const { hookedMethodId, replacementMethodId } = mangler ?? {};
  if (!hookedMethodId || hookedMethodId.isNull()) return;
  const key = method.handle.toString();
  const previous = knownMethodPointers.get(key);
  knownMethodPointers.set(key, {
    hookedMethodId,
    replacementMethodId: replacementMethodId && !replacementMethodId.isNull() ? replacementMethodId : previous?.replacementMethodId,
  });
}

function faultInMethodPointers(method: Java.Method, size: number): void {
  if (size <= 0) return;
  const faultIn = getFaultInRange();
  if (!faultIn) return;
  const known = knownMethodPointers.get(method.handle.toString());
  if (known) {
    faultIn(known.hookedMethodId, size);
    if (known.replacementMethodId) faultIn(known.replacementMethodId, size);
  } else {
    const artMethod = resolveArtMethod(method);
    if (artMethod) faultIn(artMethod, size);
  }
}

function isAccessViolation(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith("access violation accessing ");
}

// Retry if `CompactionPause` remaps `LinearAlloc` between `fault_in_range` and the JS read/write (`withRunnableArtThread`
// cannot wrap `method.implementation = ...` from outside because `cloneArtMethodInLinearAlloc()` enters it internally).
function withFaultedInMethod<T>(method: Java.Method, size: number, fn: () => T): T {
  for (let attempt = 0; ; attempt++) {
    faultInMethodPointers(method, size);
    try {
      return fn();
    } catch (e) {
      if (attempt + 1 >= UFFD_ART_METHOD_RETRIES || !getFaultInRange() || !isAccessViolation(e)) throw e;
    }
  }
}

// Issue 3 (frida-java-bridge `lib/android.js`: `ArtMethodMangler.replace()`):
//   Symptom: On Android 16+ (API 36+), hooking an ART intrinsic (e.g. `String.equals`, `Integer.bitCount`) or a
//     `kAccPreCompiled` boot-image method JIT-compiles a recursive stub that overflows the stack on call.
//   Root cause: `ArtMethodMangler.replace()` copies `originalFlags` onto `replacementMethodId` with `kAccIntrinsic`
//     (whose upper 16 bits `0xffff0000` encode the intrinsic ordinal) and `kAccPreCompiled` intact, and leaves
//     `kAccIntrinsic` set on `hookedMethodId`. Android 16 ART ignores `kAccCompileDontBother` when those bits are set.
//   Upstream PR: In `ArtMethodMangler.replace()`, mask `replacementMethodId`'s `accessFlags` to `0xffff` when
//     `originalFlags & kAccIntrinsic` (else clear `kAccPreCompiled`) before adding `kAccNative | kAccCompileDontBother`,
//     and on `hookedMethodId` replace `kAccIntrinsic` + ordinal bits with `kAccPublicApi | kAccCompileDontBother`
//     (except signature-polymorphic native methods on `MethodHandle`/`VarHandle`); `revert()` already restores `originalMethod`.
export function repairAccessFlags(method: Java.Method, target: string): void {
  const mangler = manglerOf(method);
  const { hookedMethodId, replacementMethodId, originalMethod } = mangler ?? {};
  if (!hookedMethodId || !replacementMethodId || !originalMethod || originalMethod.accessFlags === undefined) return;
  recordMethodPointers(method, mangler);
  const originalFlags = originalMethod.accessFlags >>> 0;
  if ((originalFlags & kAccNative) !== 0 && SIGNATURE_POLYMORPHIC_CLASSES.has(method.holder.$className)) {
    logger.debug(`Kept the access flags of ${target}: signature polymorphic`);
    return;
  }
  const spec = getArtMethodSpec(Java.vm);
  const accessFlagsOffset = spec.offset.accessFlags;
  withFaultedInMethod(method, spec.size, () => {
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
  });
}

// Android 12, 12L, and 13.
const UNINITIALIZED_CLASS_API_LEVELS = { min: 31, max: 33 };

const initializedClasses = new WeakSet<Java.Wrapper>();
let androidApiLevel: number | undefined;

function getAndroidApiLevel(): number {
  return (androidApiLevel ??= Java.use("android.os.Build$VERSION").SDK_INT.value as number);
}

// Issue 4 (frida-java-bridge `lib/android.js`: `ArtMethodMangler.replace()`):
//   Symptom: On Android 12, 12L, and 13 (API 31-33), hooks installed on a class before its first active use never fire.
//   Root cause: When ART runs `ClassLinker::InitializeClass()` (`<clinit>`) on API 31-33, it resets the class's
//     `ArtMethod` entrypoints (`quickCode`) after `ArtMethodMangler.replace()` already patched `hookedMethodId`.
//   Upstream PR: Before patching `hookedMethodId` on API 31-33 in `lib/class-factory.js` or `ArtMethodMangler.replace()`,
//     ensure the declaring class is initialized via `Class.forName(name, true, loader)` or `ClassLinker::EnsureInitialized`.
export function initializeClass(method: Java.Method): void {
  const apiLevel = getAndroidApiLevel();
  if (apiLevel < UNINITIALIZED_CLASS_API_LEVELS.min || apiLevel > UNINITIALIZED_CLASS_API_LEVELS.max) return;
  const holder = method.holder;
  if (initializedClasses.has(holder)) return;
  initializedClasses.add(holder);
  const className = holder.$className;
  try {
    Java.use("java.lang.Class").forName(className, true, holder.class.getClassLoader());
    logger.debug(`${logTypeName(className)} is initialized before hooking it`);
  } catch (e) {
    logger.warn(`Couldn't initialize ${logTypeName(className)} before hooking it, its hooks may miss calls: ${e}`);
  }
}

const kGcCauseBackground = 2;
const WAIT_FOR_GC_TO_COMPLETE_SYMBOL = "_ZN3art2gc4Heap19WaitForGcToCompleteENS0_7GcCauseEPNS_6ThreadE";
const UNUSED_METHOD = { className: "java.lang.Compiler", name: "disable" };

let gcInstrumentationAwaited = false;

// Issue 5 (frida-java-bridge `lib/android.js`: `ensureArtKnowsHowToHandleMethodInstrumentation()`):
//   Symptom: Installing the process's very first Java hook while a copying GC cycle is in progress crashes the app on
//     the first call to the hooked method.
//   Root cause: `instrumentArtGarbageCollection()` attaches its `ConcurrentCopying::CopyingPhase` listener lazily during
//     the first `ArtMethodMangler.replace()` call (`notifyArtMethodHooked()`), after `cloneArtMethod()` already copied
//     the `ArtMethod`'s 32-bit `declaring_class_` GcRoot. An already-running copying GC moves the `Class` object without
//     firing the listener or updating `replacementMethodId`'s `declaring_class_`.
//   Upstream PR: In `ensureArtKnowsHowToHandleMethodInstrumentation()`, after `instrumentArtGarbageCollection()`, call
//     `art::gc::Heap::WaitForGcToComplete(artHeap, kGcCauseBackground, self)` before `cloneArtMethod()` runs (or attach
//     GC instrumentation before cloning the first `ArtMethod`).
export function awaitGcInstrumentation(): void {
  if (gcInstrumentationAwaited) return;
  gcInstrumentationAwaited = true;
  try {
    const method: Java.Method = Java.use(UNUSED_METHOD.className)[UNUSED_METHOD.name].overload();
    installJavaHook(method, function () {});
    revertJavaHook(method);
    if (!waitForRunningGc()) {
      logger.debug("Heap::WaitForGcToComplete() of libart.so not found: a hook installed while a GC runs can crash the app");
    }
  } catch (e) {
    logger.debug(`Couldn't wait for a running GC before the first hook: ${e}`);
  }
}

export function waitForRunningGc(): boolean {
  const api = getApi();
  const waitForGcToComplete = Process.findModuleByName("libart.so")?.findExportByName(WAIT_FOR_GC_TO_COMPLETE_SYMBOL);
  if (api === null || !api.artHeap || !waitForGcToComplete) return false;
  // Default NativeFunction scheduling lets other threads run JS (e.g., native hooks on the GC thread) while waiting.
  const wait = new NativeFunction(waitForGcToComplete, "int", ["pointer", "int", "pointer"]);
  Java.vm.perform(() => wait(api.artHeap, kGcCauseBackground, getArtThreadFromEnv(Java.vm.getEnv())));
  return true;
}

type SharedQuickCodeEntry = { interceptor: ArtQuickCodeInterceptor; refCount: number };
type ArtClassLinkerTrampolines = { quickGenericJniTrampoline?: NativePointer; quickToInterpreterBridgeTrampoline?: NativePointer };

const sharedQuickCodeInterceptors = new Map<string, SharedQuickCodeEntry>();
const sharedQuickCodeKeys = new WeakMap<ArtMethodMangler, string>();

function manglerOf(method: Java.Method): ArtMethodMangler | undefined {
  return (method.implementation as { _m?: ArtMethodMangler } | null)?._m;
}

// Issue 2 (frida-java-bridge `lib/class-factory.js`: `methodPrototype.implementation` setter;
// `lib/android.js`: `ArtMethodMangler.revert()`):
//   Symptom: If `method.implementation = fn` throws inside `mangler.replace()`, `method.implementation` remains non-null
//     pointing to a half-installed `NativeCallback`, and later setting `method.implementation = null` can throw
//     `TypeError` if `fetchArtMethod()` failed before setting `mangler.originalMethod`.
//   Root cause: `set implementation(fn)` assigns `this._r = replacement` before calling `mangler.replace(...)` without
//     rolling back on error, leaving `this._r` set outside `holder.$f._patchedMethods` and `artController.replacedMethods`;
//     `ArtMethodMangler.revert()` calls `patchArtMethod(hookedMethodId, this.originalMethod, vm)` -> `Object.keys(null)`.
//   Upstream PR: In `lib/class-factory.js`, assign `this._r` and `_patchedMethods.add(this)` only after `mangler.replace()`
//     succeeds (reverting any partial `hookedMethodId`/`interceptor` changes in `catch`), and null-check `this.originalMethod`
//     in `ArtMethodMangler.revert()`.
function cleanupFailedImplementation(method: Java.Method, size: number): void {
  const failedMangler = manglerOf(method);
  recordMethodPointers(method, failedMangler);
  if (method.implementation === null) return;
  if (failedMangler && !failedMangler.originalMethod) failedMangler.originalMethod = {};
  try {
    faultInMethodPointers(method, size);
    method.implementation = null;
  } catch (_) {}
}

function setMethodImplementation(method: Java.Method, implementation: Java.MethodImplementation, size: number): void {
  withFaultedInMethod(method, size, () => {
    try {
      method.implementation = implementation;
    } catch (e) {
      cleanupFailedImplementation(method, size);
      throw e;
    }
    recordMethodPointers(method, manglerOf(method));
  });
}

// Issue 6 (frida-java-bridge `lib/android.js`: `ArtMethodMangler.replace()` / `revert()`, frida/frida-java-bridge#426):
//   Symptom: Hooking two methods that share the same AOT `quickCode` entrypoint (e.g. deduplicated `art_jni_trampoline`
//     stubs on `StrictMath`) and reverting them in FIFO order corrupts the prologue or unhooks the still-active method.
//   Root cause: `ArtMethodMangler.replace()` instantiates a new `ArtQuickCodeInterceptor` whenever `!isArtQuickEntrypoint(quickCode)`,
//     double-patching `quickCodeAddress` so the second interceptor's `overwrittenPrologue` records the first interceptor's
//     jump bytes instead of the original instructions; `revert()` unconditionally restores `overwrittenPrologue`.
//   Upstream PR: Reference-count `ArtQuickCodeInterceptor` instances in a module-level `Map<string, { interceptor, count }>`
//     keyed by `quickCodeAddress` inside `lib/android.js`, calling `activate()` on `0 -> 1` and `deactivate()` on `1 -> 0`.
export function installJavaHook(method: Java.Method, implementation: Java.MethodImplementation): void {
  if (method.implementation !== null) revertJavaHook(method);

  const api = getApi() as (ArtHookApi & Record<string, unknown>) | null;
  if (!api || api.flavor !== "art") {
    method.implementation = implementation;
    return;
  }
  const spec = getArtMethodSpec(Java.vm);
  const quickCodeOffset = spec.offset.quickCode;
  const artMethod = resolveArtMethod(method);
  if (quickCodeOffset === undefined || !artMethod) {
    setMethodImplementation(method, implementation, spec.size);
    return;
  }

  const quickCodeSlot = artMethod.add(quickCodeOffset);
  const { realQuickCode, flags } = withFaultedInMethod(method, spec.size, () => ({
    realQuickCode: quickCodeSlot.readPointer(),
    flags: artMethod.add(spec.offset.accessFlags).readU32() >>> 0,
  }));
  const key = realQuickCode.toString();
  const existing = sharedQuickCodeInterceptors.get(key);

  if (existing) {
    const tempEntrypoint =
      (flags & kAccNative) !== 0 ? api.artClassLinker?.quickGenericJniTrampoline : api.artClassLinker?.quickToInterpreterBridgeTrampoline;
    if (tempEntrypoint && !tempEntrypoint.isNull()) {
      withFaultedInMethod(method, spec.size, () => quickCodeSlot.writePointer(tempEntrypoint));
      try {
        setMethodImplementation(method, implementation, spec.size);
      } catch (e) {
        withFaultedInMethod(method, spec.size, () => quickCodeSlot.writePointer(realQuickCode));
        throw e;
      }
      const mangler = manglerOf(method);
      if (mangler?.originalMethod) mangler.originalMethod.quickCode = realQuickCode;
      withFaultedInMethod(method, spec.size, () => quickCodeSlot.writePointer(realQuickCode));
      if (mangler) {
        existing.refCount++;
        sharedQuickCodeKeys.set(mangler, key);
      }
      return;
    }
  }

  setMethodImplementation(method, implementation, spec.size);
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
  recordMethodPointers(method, mangler);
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
  const api = getApi() as ArtHookApi | null;
  const size = api?.flavor === "art" ? getArtMethodSpec(Java.vm).size : 0;
  withFaultedInMethod(method, size, () => {
    method.implementation = null;
  });
}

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

// Issue 7 (frida-java-bridge `index.js`: `_enumerateLoadedClasses()`):
//   Symptom: `Java.enumerateLoadedClassesSync()` deadlocks on Android 15 when another thread runs `DefineClass()` or
//     `MarkCompact` GC requests `SuspendAll`.
//   Root cause: `_enumerateLoadedClasses()` calls `Class.getName()` via JNI inside `ClassLinker::VisitClasses()` while
//     holding `classloader_classes_lock_`. Allocating Java `String`s inside that lock can trigger GC / lock-order
//     inversion with `DefineClass()` and `SuspendAll`.
//   Upstream PR: Inside the ART `VisitClasses` callback in `lib/android.js`, read descriptors natively via
//     `art::mirror::Class::GetDescriptor(klass, &tempStdString)` without JNI calls or Java heap allocations, and convert
//     JNI descriptors to `Class.getName()` format in JS.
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
  // Zero-initialized 3-pointer buffer is a valid empty libc++ std::string, reused across visits.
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

// Issue 8 (frida-java-bridge `lib/env.js`: `Env.prototype.getArrayTypeName()`):
//   Symptom: Calling a hooked constructor that has a generic parameter and a primitive array, e.g. of
//     `KeyGenParameterSpec`, throws `ClassNotFoundException: Didn't find class "int"`, and `overload("[I", ...)` doesn't
//     find the constructor.
//   Root cause: The bridge reads the parameters of constructors with `getGenericParameterTypes()`, which returns a
//     `GenericArrayType` for every array if the constructor has a generic signature. `getArrayTypeName()` names it
//     `[L<component>;`, also if the component is a primitive (`[Lint;`) or an array (`[L[Lint;;`).
//   Upstream PR: In `getArrayTypeName()`, return `[` and the component's descriptor, which has `L...;` only for classes.
const getArrayTypeName: (this: unknown, type: NativePointer) => string = Env.prototype.getArrayTypeName;
Env.prototype.getArrayTypeName = function (type: NativePointer): string {
  const name = getArrayTypeName.call(this, type);
  const component = name.match(/^\[L(.+);$/)?.[1];
  if (component === undefined) return name;
  return component.startsWith("[") ? `[${component}` : toFridaTypeName(`${component}[]`);
};

// Issue 9 (frida-java-bridge `lib/android.js`: `tryGetEnvJvmti()`):
//   Symptom: On arm64, the first `Java.use()` throws `Error: access violation accessing 0x0`, and a later one crashes the
//     app with `SIGSEGV` in `art::FindOatMethodFor()` below `JNI::FindClass()` (seen on Android 16 in an app that starts).
//   Root cause: On arm64, ART suspends a thread by making compiled Java code read address 0 (`ldr x21, [x21]`), and its
//     signal handler expects that `SIGSEGV`. `tryGetEnvJvmti()` calls `Runtime::EnsurePluginLoaded()`, which runs Java
//     code, through a `NativeFunction` without `exceptions: "propagate"`. Frida steals the signal and unwinds the call, so
//     the thread's `ManagedStack` keeps pointing to frames that are gone. x86_64 polls without a signal.
//   Workaround: create the functions of that call with `exceptions: "propagate"`. Its result is cached by the bridge.
//   Upstream PR: Pass `nativeFunctionOptions` to the `ensurePluginLoaded` `NativeFunction` in `tryGetEnvJvmti()`.
export function loadJvmti(api: { jvmti?: unknown } | null = getApi() as { jvmti?: unknown } | null): void {
  const scope = globalThis as unknown as { NativeFunction: NativeFunctionConstructor };
  const original = scope.NativeFunction;
  scope.NativeFunction = new Proxy(original, {
    construct: (target, args) => Reflect.construct(target, args.length === 3 ? [...args, { exceptions: "propagate" }] : args),
  });
  try {
    void api?.jvmti;
  } finally {
    scope.NativeFunction = original;
  }
}

// Before any Java.use(), also one of a user script.
if (Java.available) loadJvmti();
