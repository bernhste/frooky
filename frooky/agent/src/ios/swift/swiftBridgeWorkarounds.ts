import {
  TargetClassDescriptor,
  TargetContextDescriptor,
  TargetEnumDescriptor,
  TargetModuleContextDescriptor,
  TargetProtocolConformanceDescriptor,
  TargetStructDescriptor,
  TargetTypeContextDescriptor,
} from "frida-swift-bridge/dist/abi/metadata.js";
import { ContextDescriptorKind } from "frida-swift-bridge/dist/abi/metadatavalues.js";
import { RelativeIndirectablePointer } from "frida-swift-bridge/dist/basic/relativepointer.js";

// Workarounds for issues of frida-swift-bridge 3.0.2, one section each: the issue, how to reproduce it, why frooky runs
// into it and the fix. Once a bridge release fixes an issue, remove its section and use the bridge's API again where
// frooky calls the workaround.

// =====================================================================================================================
// Issue 1 - nested types of the same name collide in the bridge's type map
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
let textSegmentName: NativePointer | undefined;
let sectionSizeBuf: NativePointer | undefined;
const sectionNameBufs = new Map<string, NativePointer>();

// The start and size of a section of the `__TEXT` segment of a loaded Mach-O image, e.g. `__swift5_types`
function textSection(module: Module, sectionName: string): { start: NativePointer; size: number } | undefined {
  getSectionData ??= new NativeFunction(Module.getGlobalExportByName("getsectiondata"), "pointer", ["pointer", "pointer", "pointer", "pointer"]);
  textSegmentName ??= Memory.allocUtf8String("__TEXT");
  sectionSizeBuf ??= Memory.alloc(Process.pointerSize);
  let section = sectionNameBufs.get(sectionName);
  if (!section) {
    section = Memory.allocUtf8String(sectionName);
    sectionNameBufs.set(sectionName, section);
  }
  const start = getSectionData(module.base, textSegmentName, section, sectionSizeBuf);
  return start.isNull() ? undefined : { start, size: sectionSizeBuf.readU64().toNumber() };
}

// The descriptor a record of `__swift5_types` points to, or null for an Objective-C class name or class
function descriptorOfRecord(record: NativePointer): NativePointer | null {
  const offset = record.readS32();
  const target = record.add(offset & ~3);
  switch (offset & 3) {
    case DIRECT_TYPE_DESCRIPTOR:
      return target;
    case INDIRECT_TYPE_DESCRIPTOR: {
      const descriptor = target.readPointer().strip();
      return descriptor.isNull() ? null : descriptor;
    }
    default:
      return null;
  }
}

// Reads both non-generic and generic Swift type descriptors from a module's `__swift5_types` section in one pass
function collectModuleTypeDescriptors(module: Module, nonGeneric: SwiftTypeDescriptor[], generic: SwiftTypeDescriptor[]): void {
  const section = textSection(module, "__swift5_types");
  if (!section) return;
  for (let offset = 0; offset + RECORD_SIZE <= section.size; offset += RECORD_SIZE) {
    const handle = descriptorOfRecord(section.start.add(offset));
    if (!handle) continue;
    const context = new TargetContextDescriptor(handle);
    const target = context.isGeneric() ? generic : nonGeneric;
    switch (context.getKind()) {
      case ContextDescriptorKind.Class:
        target.push(new TargetClassDescriptor(handle));
        break;
      case ContextDescriptorKind.Struct:
        target.push(new TargetStructDescriptor(handle));
        break;
      case ContextDescriptorKind.Enum:
        target.push(new TargetEnumDescriptor(handle));
        break;
    }
  }
}

export type ModuleTypeDescriptors = { nonGeneric: SwiftTypeDescriptor[]; generic: SwiftTypeDescriptor[] };

// Non-generic and generic Swift type descriptors of one module, collected in a single pass
export function moduleTypeDescriptors(module: Module): ModuleTypeDescriptors {
  const nonGeneric: SwiftTypeDescriptor[] = [];
  const generic: SwiftTypeDescriptor[] = [];
  try {
    collectModuleTypeDescriptors(module, nonGeneric, generic);
  } catch {
    // e.g. a module that was unloaded meanwhile
  }
  return { nonGeneric, generic };
}

// Non-generic and generic Swift type descriptors of every loaded module
export function loadedAllTypeDescriptors(): ModuleTypeDescriptors {
  const nonGeneric: SwiftTypeDescriptor[] = [];
  const generic: SwiftTypeDescriptor[] = [];
  for (const module of Process.enumerateModules()) {
    const descriptors = moduleTypeDescriptors(module);
    nonGeneric.push(...descriptors.nonGeneric);
    generic.push(...descriptors.generic);
  }
  return { nonGeneric, generic };
}

// The descriptors of the non-generic Swift types of every loaded module, or of the generic ones, e.g. `Swift.Range`,
// which the bridge can't build
export function loadedTypeDescriptors(generic = false): SwiftTypeDescriptor[] {
  const all = loadedAllTypeDescriptors();
  return generic ? all.generic : all.nonGeneric;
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
// Issue 2 - weak-linked protocol conformances and arm64e indirect pointers crash the bridge on import
// =====================================================================================================================

// Issue: `lib/macho.js` binds the protocol conformances of every loaded module as soon as it is imported. For a
// conformance of kind `IndirectTypeDescriptor`, `TargetProtocolConformanceDescriptor.getTypeDescriptor()` reads the
// indirect slot with `readPointer()`, which returns Frida's `NULL` (`0x0`), not JS `null`, when a weak-linked external
// type descriptor is absent at run time (e.g. in Apple's `CloudAttestation.framework` on an iOS device). `macho.js`
// checks `typeDescPtr === null` and reads flags at `0x0`. Indirect pointers in `TargetTypeReference` and
// `RelativeIndirectablePointer` also aren't stripped of arm64e pointer authentication bits.
//
// Repro: `import "frida-swift-bridge"` on an iOS device throws `Error: access violation accessing 0x0` in
// `TargetContextDescriptor.flags` from `bindProtocolConformances`.
//
// frooky runs into it whenever the iOS agent, its tests or the Swift ABI probe imports `frida-swift-bridge`,
// `lib/macho.js` or `lib/types.js`.
//
// Fix: patch both methods on `abi/metadata.js` and `basic/relativepointer.js`, neither of which imports `lib/macho.js`,
// and import this file before `frida-swift-bridge`, `lib/macho.js` or `lib/types.js`. Remove this once the bridge skips
// `0x0` indirect type descriptors and strips arm64e pointers.

const rawIndirectGet = RelativeIndirectablePointer.prototype.get;
RelativeIndirectablePointer.prototype.get = function (): NativePointer {
  const pointer = rawIndirectGet.call(this) as NativePointer;
  return pointer.isNull() ? pointer : pointer.strip();
};

// the bridge's .d.ts types getTypeDescriptor() without null (built without strictNullChecks), though it returns null
const conformancePrototype = TargetProtocolConformanceDescriptor.prototype as {
  getTypeDescriptor(): NativePointer | null;
};
const rawGetTypeDescriptor = conformancePrototype.getTypeDescriptor;
conformancePrototype.getTypeDescriptor = function (): NativePointer | null {
  const descriptor = rawGetTypeDescriptor.call(this);
  if (descriptor === null || descriptor.isNull()) return null;
  return descriptor.strip();
};
