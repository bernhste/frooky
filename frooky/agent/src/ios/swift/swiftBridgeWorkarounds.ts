import {
  TargetClassDescriptor,
  TargetContextDescriptor,
  TargetEnumDescriptor,
  TargetEnumMetadata,
  TargetModuleContextDescriptor,
  TargetStructDescriptor,
  TargetStructMetadata,
  TargetTypeContextDescriptor,
} from "frida-swift-bridge/dist/abi/metadata.js";
import { ContextDescriptorKind, MetadataKind } from "frida-swift-bridge/dist/abi/metadatavalues.js";
import { makeBufferFromValue, RawFields, sizeInQWordsRounded } from "frida-swift-bridge/dist/lib/buffer.js";
import { INDRIECT_RETURN_REGISTER, MAX_LOADABLE_SIZE, shouldPassIndirectly } from "frida-swift-bridge/dist/lib/callingconvention.js";
import { findProtocolDescriptor, untypedMetadataFor } from "frida-swift-bridge/dist/lib/macho.js";
import { parseSwiftMethodSignature } from "frida-swift-bridge/dist/lib/symbols.js";
import { EnumValue, ObjectInstance, ProtocolComposition, RuntimeInstance, StructValue, ValueInstance } from "frida-swift-bridge/dist/lib/types.js";

// Workarounds for issues of frida-swift-bridge 3.0.2, one section each: the issue, how to reproduce it, why frooky runs
// into it and the fix. Once a bridge release fixes an issue, remove its section and use the bridge's API again where
// frooky calls the workaround.

// =====================================================================================================================
// Issue 1 - Swift.Interceptor.attach(): a call's indirect return value is read from another call's address
// =====================================================================================================================

// Issue: attach() keeps the address of an indirect return value (x8 on entry) in one variable of its closure for all
// calls of the function. When a second call starts before the first returns, on another thread or recursively, it
// overwrites the address, and the first call's onLeave reads its return value from the second call's address.
//
// Repro: hook a Swift function that returns a struct larger than four words (returned through x8) and calls itself
// once, or that two threads call at the same time: onLeave of the outer call gets the inner call's value.
//
// frooky runs into it because every call of a hooked method that returns a value reads that value in onLeave, on
// whichever thread the app calls it.
//
// Fix: attachSwiftHook() of issue 3, a copy of the bridge's attach(), keeps x8 on the call's InvocationContext.

// =====================================================================================================================
// Issue 2 - nested types of the same name collide in the bridge's type map
// =====================================================================================================================

// Issue: the bridge keeps the types of every module in a map by getFullTypeName(), `${module}.${name}`, without the
// types a type is nested in. Of nested types with the same name, only the last one read is kept, e.g. one of
// CryptoKit's `P256.Signing.PrivateKey` and `P256.KeyAgreement.PrivateKey`, both `CryptoKit.PrivateKey`. The names
// in demangled symbols are qualified (`CryptoKit.Insecure.MD5`), so a nested type's name matches no key.
//
// Repro: `getAllFullTypeData().map(({ descriptor }) => descriptor.getFullTypeName())` in an app that loads CryptoKit
// lists `CryptoKit.PrivateKey` once; `untypedMetadataFor("CryptoKit.Insecure.MD5")` throws.
//
// frooky runs into it because a hook file names a type as its symbols do, nested types too.
//
// Fix: frooky reads the type descriptors of every loaded module itself and names each by walking its parent
// contexts. Remove this once the bridge keys its types by their qualified names; then use getAllFullTypeData().

export type SwiftTypeDescriptor = TargetClassDescriptor | TargetStructDescriptor | TargetEnumDescriptor;

const TYPE_KINDS = new Set([ContextDescriptorKind.Class, ContextDescriptorKind.Struct, ContextDescriptorKind.Enum]);

// guards against a corrupt parent chain; types are nested a few levels deep
const MAX_NESTING = 32;

// the kind of a record of `__swift5_types`, in its two low bits
const DIRECT_TYPE_DESCRIPTOR = 0;
const INDIRECT_TYPE_DESCRIPTOR = 1;

// a record of `__swift5_types` is a 32-bit offset from itself
const RECORD_SIZE = 4;

let getSectionData: NativeFunction<NativePointer, [NativePointer, NativePointer, NativePointer, NativePointer]> | undefined;

// The start and size of a section of the `__TEXT` segment of a loaded Mach-O image, e.g. `__swift5_types`
function textSection(module: Module, sectionName: string): { start: NativePointer; size: number } | undefined {
  getSectionData ??= new NativeFunction(Module.getGlobalExportByName("getsectiondata"), "pointer", ["pointer", "pointer", "pointer", "pointer"]);
  const segment = Memory.allocUtf8String("__TEXT");
  const section = Memory.allocUtf8String(sectionName);
  const size = Memory.alloc(Process.pointerSize);
  const start = getSectionData(module.base, segment, section, size);
  return start.isNull() ? undefined : { start, size: size.readU64().toNumber() };
}

// The descriptor a record of `__swift5_types` points to, or null for an Objective-C class name or class
function descriptorOfRecord(record: NativePointer): NativePointer | null {
  const offset = record.readS32();
  const target = record.add(offset & ~3);
  switch (offset & 3) {
    case DIRECT_TYPE_DESCRIPTOR:
      return target;
    case INDIRECT_TYPE_DESCRIPTOR:
      return target.readPointer().strip();
    default:
      return null;
  }
}

// The non-generic classes, structs and enums of a module, from its `__swift5_types` section
function moduleTypeDescriptors(module: Module): SwiftTypeDescriptor[] {
  const section = textSection(module, "__swift5_types");
  if (!section) return [];
  const descriptors: SwiftTypeDescriptor[] = [];
  for (let offset = 0; offset + RECORD_SIZE <= section.size; offset += RECORD_SIZE) {
    const handle = descriptorOfRecord(section.start.add(offset));
    if (!handle) continue;
    const context = new TargetContextDescriptor(handle);
    if (context.isGeneric()) continue;
    switch (context.getKind()) {
      case ContextDescriptorKind.Class:
        descriptors.push(new TargetClassDescriptor(handle));
        break;
      case ContextDescriptorKind.Struct:
        descriptors.push(new TargetStructDescriptor(handle));
        break;
      case ContextDescriptorKind.Enum:
        descriptors.push(new TargetEnumDescriptor(handle));
        break;
    }
  }
  return descriptors;
}

// The descriptors of the non-generic Swift types of every loaded module
export function loadedTypeDescriptors(): SwiftTypeDescriptor[] {
  return Process.enumerateModules().flatMap((module) => {
    try {
      return moduleTypeDescriptors(module);
    } catch {
      // e.g. a module that was unloaded meanwhile
      return [];
    }
  });
}

// The descriptor of a context's parent, or null for a module, which has none. A parent in another image is reached
// through a pointer, signed on arm64e.
function parentOf(context: TargetContextDescriptor): NativePointer | null {
  const parent = (context.parent as TargetContextDescriptor["parent"] | null)?.get();
  return parent && !parent.isNull() ? parent.strip() : null;
}

// The name of a type with its module and the types it is nested in, as demangled symbols name it, e.g.
// `CryptoKit.Insecure.MD5`; the bridge's getFullTypeName() leaves out the enclosing types (`CryptoKit.MD5`). undefined
// for a type in an extension or a private one (in an anonymous context), whose descriptors don't name what encloses it.
export function qualifiedTypeName(descriptor: TargetTypeContextDescriptor): string | undefined {
  const names = [descriptor.name];
  let parent = parentOf(descriptor);
  for (let depth = 0; parent && depth < MAX_NESTING; depth++) {
    const context = new TargetContextDescriptor(parent);
    const kind = context.getKind();
    if (kind === ContextDescriptorKind.Module) return [new TargetModuleContextDescriptor(parent).name, ...names].join(".");
    if (!TYPE_KINDS.has(kind)) return undefined;
    names.unshift(new TargetTypeContextDescriptor(parent).name);
    parent = parentOf(context);
  }
  return undefined;
}

// =====================================================================================================================
// Issue 3 - Swift.Interceptor.attach(): "Can't find symbol at 0x..." for the exported functions of Apple's frameworks
// =====================================================================================================================

// Issue: attach() looks up the symbol of the function's address again with CoreSymbolication to parse its types, and
// throws "Can't find symbol at 0x..." when that finds none: for the exported functions of Apple's frameworks in the
// iOS Simulator, e.g. `CryptoKit.SymmetricKey.init(size:)`, although the framework's exports list it there.
//
// Repro (iOS 26 Simulator of Xcode 26.3, arm64, Frida 17.31): find `$s9CryptoKit12SymmetricKeyV4sizeAcA0cD4SizeV_tcfC`
// in CryptoKit's exports and pass its address to Swift.Interceptor.attach().
//
// frooky runs into it because it finds methods by their exports and symbols, so it knows the symbol already.
//
// Fix: attachSwiftHook(), a copy of the bridge's attach() that takes the demangled symbol from the caller, and keeps
// x8 per call for issue 1. Otherwise it maps arguments and return values as the bridge does. Once a bridge release
// fixes issues 1 and 3, frooky calls Swift.Interceptor.attach() again; if it fixes only one, keep the copy.

type SwiftInterceptorCallbacks = {
  onEnter?: (this: InvocationContext, args: RuntimeInstance[]) => void;
  onLeave?: (this: InvocationContext, returnValue: RuntimeInstance) => void;
};

// `demangledSymbol` is the function's, e.g. `static MyApp.Api.check(Swift.Int) -> Swift.Bool`
export function attachSwiftHook(target: NativePointer, demangledSymbol: string, callbacks: SwiftInterceptorCallbacks): InvocationListener {
  const parsed = parseSwiftMethodSignature(demangledSymbol);
  const onEnter = function (this: InvocationContext, args: InvocationArguments) {
    this.swiftIndirectResult = (this.context as unknown as Record<string, NativePointer>)[INDRIECT_RETURN_REGISTER];
    if (!callbacks.onEnter) return;
    const swiftArgs: RuntimeInstance[] = [];
    let argsIndex = 0;
    for (const argTypeName of parsed.argTypeNames) {
      if (isProtocolTypeName(argTypeName)) {
        const composition = ProtocolComposition.fromSignature(argTypeName);
        const size = composition.sizeofExistentialContainer;
        let buffer: NativePointer;
        if (size <= MAX_LOADABLE_SIZE) {
          const sizeQWords = sizeInQWordsRounded(size);
          buffer = makeBufferFromValue(sliceArgs(args, argsIndex, argsIndex + sizeQWords));
          argsIndex += sizeQWords;
        } else {
          buffer = args[argsIndex++];
        }
        swiftArgs.push(ValueInstance.fromExistentialContainer(buffer, composition));
        continue;
      }
      const argType = untypedMetadataFor(argTypeName);
      if (argType.isClassObject()) {
        swiftArgs.push(new ObjectInstance(args[argsIndex++]));
        continue;
      }
      const sizeQWords = sizeInQWordsRounded(argType.getTypeLayout().stride);
      const raw = sliceArgs(args, argsIndex, argsIndex + sizeQWords);
      const kind = argType.getKind();
      if (kind === MetadataKind.Struct) swiftArgs.push(new StructValue(argType as TargetStructMetadata, { raw }));
      else if (kind === MetadataKind.Enum) swiftArgs.push(new EnumValue(argType as TargetEnumMetadata, { raw }));
      else throw new Error(`Unhandled metadata kind: ${kind}`);
      argsIndex += sizeQWords;
    }
    callbacks.onEnter.call(this, swiftArgs);
  };
  const onLeave = callbacks.onLeave
    ? function (this: InvocationContext, returnValue: InvocationReturnValue) {
        const indirectResult: NativePointer = this.swiftIndirectResult;
        const registers = this.context as unknown as Record<string, NativePointer>;
        const retTypeName = parsed.retTypeName;
        let swiftReturnValue: RuntimeInstance;
        if (isProtocolTypeName(retTypeName)) {
          const composition = ProtocolComposition.fromSignature(retTypeName);
          const size = composition.sizeofExistentialContainer;
          const buffer =
            size <= MAX_LOADABLE_SIZE
              ? makeBufferFromValue([...Array(sizeInQWordsRounded(size)).keys()].map((i) => registers[`x${i}`]))
              : indirectResult;
          swiftReturnValue = ValueInstance.fromExistentialContainer(buffer, composition);
        } else {
          const retType = untypedMetadataFor(retTypeName);
          if (retType.isClassObject()) {
            swiftReturnValue = new ObjectInstance(returnValue);
          } else {
            const stride = retType.getTypeLayout().stride;
            swiftReturnValue =
              stride <= MAX_LOADABLE_SIZE && !shouldPassIndirectly(retType)
                ? ValueInstance.fromRaw(
                    [...Array(sizeInQWordsRounded(stride)).keys()].map((i) => registers[`x${i}`]),
                    retType as TargetStructMetadata | TargetEnumMetadata,
                  )
                : ValueInstance.fromCopy(indirectResult, retType as TargetStructMetadata | TargetEnumMetadata);
          }
        }
        callbacks.onLeave!.call(this, swiftReturnValue);
      }
    : undefined;
  return Interceptor.attach(target, { onEnter, ...(onLeave && { onLeave }) });
}

function isProtocolTypeName(name: string): boolean {
  return name.includes("&") || Boolean(findProtocolDescriptor(name));
}

function sliceArgs(args: InvocationArguments, start: number, end: number): RawFields {
  const raw: NativePointer[] = [];
  for (let i = start; i < end; i++) raw.push(args[i]);
  return raw;
}
