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

// Workarounds for frida-swift-bridge 3.0.2 bugs; remove each section once fixed upstream.

// Issue 1: frida-swift-bridge keys types by `${module}.${name}` without enclosing types, causing nested types
// with identical names (e.g. CryptoKit P256.Signing.PrivateKey vs P256.KeyAgreement.PrivateKey) to collide.
// Workaround: read __swift5_types directly and walk parent contexts to build qualified names.

export type SwiftTypeDescriptor = TargetClassDescriptor | TargetStructDescriptor | TargetEnumDescriptor;

const TYPE_KINDS = new Set([ContextDescriptorKind.Class, ContextDescriptorKind.Struct, ContextDescriptorKind.Enum]);

const MAX_NESTING = 32;

// __swift5_types records are 4-byte relative offsets with the kind in the low 2 bits.
const DIRECT_TYPE_DESCRIPTOR = 0;
const INDIRECT_TYPE_DESCRIPTOR = 1;
const RECORD_SIZE = 4;

let getSectionData: NativeFunction<NativePointer, [NativePointer, NativePointer, NativePointer, NativePointer]> | undefined;
let textSegmentName: NativePointer | undefined;
let sectionSizeBuf: NativePointer | undefined;
const sectionNameBufs = new Map<string, NativePointer>();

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

export function moduleTypeDescriptors(module: Module): ModuleTypeDescriptors {
  const nonGeneric: SwiftTypeDescriptor[] = [];
  const generic: SwiftTypeDescriptor[] = [];
  try {
    collectModuleTypeDescriptors(module, nonGeneric, generic);
  } catch {
    // Module may have been unloaded concurrently.
  }
  return { nonGeneric, generic };
}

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

export function loadedTypeDescriptors(generic = false): SwiftTypeDescriptor[] {
  const all = loadedAllTypeDescriptors();
  return generic ? all.generic : all.nonGeneric;
}

// Cross-image parent pointers are PAC-signed on arm64e.
function parentOf(context: TargetContextDescriptor): NativePointer | null {
  const parent = (context.parent as TargetContextDescriptor["parent"] | null)?.get();
  return parent && !parent.isNull() ? parent.strip() : null;
}

// Returns undefined for types in extensions or anonymous contexts whose parent chain has no named enclosing type.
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

// Issue 2: lib/macho.js binds all protocol conformances at import time. Weak-linked IndirectTypeDescriptor slots
// read as Frida NULL (0x0) rather than JS null, causing a null dereference on import; indirect pointers also lack
// arm64e PAC stripping. Patch both prototypes before importing frida-swift-bridge, lib/macho.js, or lib/types.js.

const rawIndirectGet = RelativeIndirectablePointer.prototype.get;
RelativeIndirectablePointer.prototype.get = function (): NativePointer {
  const pointer = rawIndirectGet.call(this) as NativePointer;
  return pointer.isNull() ? pointer : pointer.strip();
};

// Bridge .d.ts omits null (built without strictNullChecks), though getTypeDescriptor() can return null.
const conformancePrototype = TargetProtocolConformanceDescriptor.prototype as {
  getTypeDescriptor(): NativePointer | null;
};
const rawGetTypeDescriptor = conformancePrototype.getTypeDescriptor;
conformancePrototype.getTypeDescriptor = function (): NativePointer | null {
  const descriptor = rawGetTypeDescriptor.call(this);
  if (descriptor === null || descriptor.isNull()) return null;
  return descriptor.strip();
};
