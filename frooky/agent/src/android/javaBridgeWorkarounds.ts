import Java from "frida-java-bridge";
import { getApi, getArtMethodSpec, getArtThreadFromEnv, makeArtClassVisitor, withRunnableArtThread } from "frida-java-bridge/lib/android.js";
import { logger } from "../shared/logger";

declare module "frida-java-bridge/lib/android.js" {
  export function getArtMethodSpec(vm: Java.VM): { size: number; offset: { jniCode: number; quickCode: number; accessFlags: number } };
  export function getArtThreadFromEnv(env: Java.Env): NativePointer;
  export function withRunnableArtThread(vm: Java.VM, env: Java.Env, fn: (thread: NativePointer) => void): void;
  export function makeArtClassVisitor(visit: (klass: NativePointer) => boolean): unknown;
}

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
  replacementMethodId?: NativePointer;
  originalMethod?: { accessFlags: number; quickCode?: NativePointer };
  interceptor?: ArtQuickCodeInterceptor | null;
};

// Android 16 ART ignores kAccCompileDontBother on intrinsics and kAccPreCompiled replacements, JIT-compiling a stub
// that recurses into the hook until stack overflow; hooking also corrupts intrinsic ordinals in the high flag bits.
// Strip kAccPreCompiled/intrinsic bits on the replacement and mark hooked intrinsics as plain public API methods.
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

// Android 12, 12L, and 13.
const UNINITIALIZED_CLASS_API_LEVELS = { min: 31, max: 33 };

const initializedClasses = new WeakSet<Java.Wrapper>();
let androidApiLevel: number | undefined;

function getAndroidApiLevel(): number {
  return (androidApiLevel ??= Java.use("android.os.Build$VERSION").SDK_INT.value as number);
}

// On Android 12-13, hooks installed before a class's first active use miss calls once ART initializes the class.
// Eagerly initialize the class before setting `implementation`.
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

const kGcCauseBackground = 2;
const WAIT_FOR_GC_TO_COMPLETE_SYMBOL = "_ZN3art2gc4Heap19WaitForGcToCompleteENS0_7GcCauseEPNS_6ThreadE";
const UNUSED_METHOD = { className: "java.lang.Compiler", name: "disable" };

let gcInstrumentationAwaited = false;

// frida-java-bridge attaches GC copy listeners on the first hook. If a copying GC is already running then, it moves
// the hooked class without updating the bridge's ArtMethod copy, crashing on the first call. Trigger listener setup
// on an unused method and wait for any active GC to finish before installing real hooks.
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

// Workaround for frida-packages/frida-java-bridge#426: refcount ArtQuickCodeInterceptor per shared AOT quickCode
// address so hooking/reverting methods that share a trampoline does not double-patch or corrupt its prologue.
// Temporarily swap to ART's generic entrypoint while installing so the bridge skips creating a duplicate interceptor.
export function installJavaHook(method: Java.Method, implementation: Java.MethodImplementation): void {
  if (method.implementation !== null) revertJavaHook(method);

  const api = getApi() as ({ flavor?: string; artClassLinker?: ArtClassLinkerTrampolines } & Record<string, unknown>) | null;
  const spec = getArtMethodSpec(Java.vm);
  const quickCodeOffset = spec.offset.quickCode;
  const artMethod = method.handle;
  // Skip Dalvik, missing offsets, or opaque jmethodIDs (odd pointers).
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

// Java.enumerateLoadedClassesSync() calls Class.getName() inside VisitClasses() while holding
// classloader_classes_lock_, which can deadlock with DefineClass() and MarkCompact GC SuspendAll on Android 15.
// Read descriptors natively via Class::GetDescriptor() instead, avoiding Java calls and JNI global refs.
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
