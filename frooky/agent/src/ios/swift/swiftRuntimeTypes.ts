import ObjC from "frida-objc-bridge";
import { ContextDescriptorKind } from "frida-swift-bridge/dist/abi/metadatavalues.js";
import { TargetContextDescriptor, TargetModuleContextDescriptor, TargetTypeContextDescriptor } from "frida-swift-bridge/dist/abi/metadata.js";
import type { TargetClassDescriptor, TargetEnumDescriptor, TargetStructDescriptor } from "frida-swift-bridge/dist/abi/metadata.js";
import type { Class, Enum, Struct } from "frida-swift-bridge/dist/lib/types.js";
// before any lazy import of frida-swift-bridge's lib/macho.js and lib/types.js, which run macho.js at import time
import { moduleTypeDescriptors, qualifiedTypeName, SwiftTypeDescriptor } from "./swiftBridgeWorkarounds";
import { findCachedModuleByAddress } from "../../native/cachedModuleMap";
import { SwiftTypeKind } from "../../shared/hook/hookDeclaration";
import { FROZEN_SWIFT_TYPES } from "./frozenSwiftTypes";
import {
  aggregate,
  arrayLayout,
  enumLayout,
  genericArguments,
  importedIntegerLayout,
  knownLayout,
  layoutOfTypeName,
  opaqueParts,
  optionalLayout,
  referenceLayout,
  SwiftEnumCase,
  SwiftField,
  SwiftLayout,
} from "./swiftTypeLayout";

// The Swift types of the loaded modules, and their layouts from the type metadata of the Swift runtime
// (include/swift/ABI/Metadata.h of the Swift repository).

export type SwiftType = Class | Struct | Enum;

// the qualified names of the types typeEntriesOf() built, by type
const qualifiedNames = new Map<SwiftType, string>();

// e.g. `MyApp.LoginViewModel`, or `CryptoKit.Insecure.MD5` for a nested type
export function qualifiedName(swiftType: SwiftType): string {
  return qualifiedNames.get(swiftType) ?? `${swiftType.$moduleName}.${swiftType.$name}`;
}

// The names a hook file can give a type: its qualified name and each shorter one down to its own name, e.g.
// `CryptoKit.Insecure.MD5`, `Insecure.MD5` and `MD5`
export function typeNameSuffixes(qualifiedName: string): string[] {
  const parts = qualifiedName.split(".");
  return parts.map((_, i) => parts.slice(i).join("."));
}

const KINDS_BY_DESCRIPTOR_KIND = new Map<ContextDescriptorKind, SwiftTypeKind>([
  [ContextDescriptorKind.Class, "class"],
  [ContextDescriptorKind.Struct, "struct"],
  [ContextDescriptorKind.Enum, "enum"],
]);

// A type of a loaded module, by its descriptor: building its Class, Struct or Enum parses its vtable and fields, which
// for every type of every module, as `Swift.modules` does, blocks the agent for many seconds. `names` are the names it
// can be declared by, see typeNameSuffixes().
export type TypeEntry = { kind: SwiftTypeKind; qualifiedName: string; names: string[]; descriptor: SwiftTypeDescriptor; build: () => SwiftType };

const KINDS = [...KINDS_BY_DESCRIPTOR_KIND.values()];

// the entries of each kind, of every indexed module
const typeEntries = new Map<SwiftTypeKind, TypeEntry[]>(KINDS.map((k) => [k, []]));
// the entries of each kind indexed by every suffix name they can be declared by, for O(1) exact lookups
const typeEntriesBySuffix = new Map<SwiftTypeKind, Map<string, TypeEntry[]>>(KINDS.map((k) => [k, new Map()]));
// the entries of every kind by qualified name
const typeEntriesByName = new Map<string, TypeEntry>();
// the descriptors of the generic types of the indexed modules, by qualified name
const genericDescriptorsByName = new Map<string, NativePointer>();
// the entries of each indexed module, by its path; a module without Swift types has none
const typeEntriesByModule = new Map<string, TypeEntry[]>();
let typeIndexBuilt = false;

type SwiftBridgeTypes = { Class: typeof Class; Struct: typeof Struct; Enum: typeof Enum };
let bridgeTypes: SwiftBridgeTypes | undefined;

// Lazily loads frida-swift-bridge's type wrappers so non-Swift sessions never trigger lib/macho.js at import time
export async function ensureSwiftBridgeTypes(): Promise<void> {
  if (!bridgeTypes) {
    const mod = await import("frida-swift-bridge/dist/lib/types.js");
    bridgeTypes = { Class: mod.Class, Struct: mod.Struct, Enum: mod.Enum };
  }
}

function addTypeEntry(descriptor: SwiftTypeDescriptor, moduleEntries: TypeEntry[]): void {
  const entryKind = KINDS_BY_DESCRIPTOR_KIND.get(descriptor.getKind());
  if (!entryKind) return;
  const fullName = qualifiedTypeName(descriptor) ?? descriptor.getFullTypeName();
  let built: SwiftType | undefined;
  const build = (): SwiftType => {
    if (!built) {
      if (!bridgeTypes) throw new Error("Swift bridge types not initialized; call ensureSwiftBridgeTypes() first");
      built =
        entryKind === "class"
          ? new bridgeTypes.Class(descriptor as TargetClassDescriptor, {})
          : entryKind === "struct"
            ? new bridgeTypes.Struct(descriptor as TargetStructDescriptor, {})
            : new bridgeTypes.Enum(descriptor as TargetEnumDescriptor, {});
      qualifiedNames.set(built, fullName);
    }
    return built;
  };
  const names = typeNameSuffixes(fullName);
  const entry: TypeEntry = { kind: entryKind, qualifiedName: fullName, names, descriptor, build };
  typeEntries.get(entryKind)!.push(entry);
  typeEntriesByName.set(fullName, entry);
  moduleEntries.push(entry);
  const suffixMap = typeEntriesBySuffix.get(entryKind)!;
  for (const name of names) {
    let list = suffixMap.get(name);
    if (!list) {
      list = [];
      suffixMap.set(name, list);
    }
    list.push(entry);
  }
}

// Adds the Swift types of the modules the index doesn't have yet; each module is read once
export function indexModules(modules: readonly Module[]): void {
  for (const module of modules) {
    if (typeEntriesByModule.has(module.path)) continue;
    const moduleEntries: TypeEntry[] = [];
    typeEntriesByModule.set(module.path, moduleEntries);
    const { nonGeneric, generic } = moduleTypeDescriptors(module);
    for (const descriptor of nonGeneric) addTypeEntry(descriptor, moduleEntries);
    for (const descriptor of generic) {
      const name = qualifiedTypeName(descriptor);
      if (name) genericDescriptorsByName.set(name, descriptor.handle);
    }
  }
}

// Adds the Swift types of every module loaded since the last call, e.g. at each resolution pass
export function refreshTypeIndex(): void {
  typeIndexBuilt = true;
  indexModules(Process.enumerateModules());
}

function ensureTypeIndex(): void {
  if (!typeIndexBuilt) refreshTypeIndex();
}

// The types of the indexed modules, or only those of `modules`, which are indexed first
export function typeEntriesOf(kind: SwiftTypeKind, modules?: readonly Module[]): readonly TypeEntry[] {
  ensureTypeIndex();
  if (!modules) return typeEntries.get(kind)!;
  indexModules(modules);
  return modules.flatMap((module) => (typeEntriesByModule.get(module.path) ?? []).filter((entry) => entry.kind === kind));
}

// O(1) exact lookup of indexed types of `kind` matching a qualified or suffix name
export function typeEntriesMatchingName(kind: SwiftTypeKind, declaredName: string): readonly TypeEntry[] {
  ensureTypeIndex();
  return typeEntriesBySuffix.get(kind)!.get(declaredName) ?? [];
}

export function typeEntryNamed(qualifiedName: string): TypeEntry | undefined {
  ensureTypeIndex();
  return typeEntriesByName.get(qualifiedName);
}

function genericTypeDescriptorNamed(qualifiedName: string): NativePointer | undefined {
  ensureTypeIndex();
  return genericDescriptorsByName.get(qualifiedName);
}

// =====================================================================================================================
// The Swift runtime
// =====================================================================================================================

type Runtime = {
  getTypeByMangledNameInContext: NativeFunction<NativePointer, [NativePointer, number, NativePointer, NativePointer]>;
  getTypeName: NativeFunction<[NativePointer, UInt64], [NativePointer, number]>;
  dynamicCast: NativeFunction<number, [NativePointer, NativePointer, NativePointer, NativePointer, number]>;
};

let runtime: Runtime | undefined;

function swiftRuntime(): Runtime {
  if (!runtime) {
    const core = Process.getModuleByName("libswiftCore.dylib");
    runtime = {
      getTypeByMangledNameInContext: new NativeFunction(core.getExportByName("swift_getTypeByMangledNameInContext"), "pointer", [
        "pointer",
        "size_t",
        "pointer",
        "pointer",
      ]),
      // returns a TypeNamePair, the text and its length, in x0 and x1
      getTypeName: new NativeFunction(core.getExportByName("swift_getTypeName"), ["pointer", "uint64"], ["pointer", "bool"]),
      // (dest, src, srcType, targetType, flags) -> whether it cast
      dynamicCast: new NativeFunction(core.getExportByName("swift_dynamicCast"), "bool", ["pointer", "pointer", "pointer", "pointer", "size_t"]),
    };
  }
  return runtime;
}

// The qualified name of a type by its metadata, as demangled names write it, e.g. `Swift.Optional<Swift.Int>`
function typeNameOf(metadata: NativePointer): string {
  const [text, length] = swiftRuntime().getTypeName(metadata, 1);
  return text.readUtf8String(length.toNumber()) ?? "";
}

// A relative pointer at `address`: a 32-bit offset from itself, 0 for none
function relative(address: NativePointer): NativePointer | null {
  const offset = address.readS32();
  return offset === 0 ? null : address.add(offset);
}

// The length of a mangled name of a type in metadata: it ends at a 0 byte, and contains references to descriptors,
// 0x01-0x17 followed by a 32-bit offset, 0x18-0x1f followed by a pointer, which may contain 0 bytes
function mangledNameLength(name: NativePointer): number {
  let length = 0;
  for (;;) {
    const c = name.add(length).readU8();
    if (c === 0) return length;
    if (c >= 0x01 && c <= 0x17) length += 5;
    else if (c >= 0x18 && c <= 0x1f) length += 1 + Process.pointerSize;
    else length++;
  }
}

// The metadata of the type of a mangled name, e.g. of a field or an enum's payload in the context of the type that
// declares it, with the generic arguments of that type's metadata
function metadataOfMangledName(name: NativePointer, context: NativePointer, genericArgs: NativePointer): NativePointer | null {
  const metadata = swiftRuntime().getTypeByMangledNameInContext(name, mangledNameLength(name), context, genericArgs);
  return metadata.isNull() ? null : metadata;
}

// A record of a type's field descriptor (swift/RemoteInspection/Records.h): a field, or a case of an enum
type FieldRecord = { name: string; mangledTypeName: NativePointer | null; indirect: boolean };

const INDIRECT_CASE = 0x1;

// The fields of a struct or the cases of an enum, in declaration order, or undefined without reflection metadata
function fieldRecords(descriptor: NativePointer): FieldRecord[] | undefined {
  const fields = relative(descriptor.add(16));
  if (!fields) return undefined;
  const recordSize = fields.add(10).readU16();
  const count = fields.add(12).readU32();
  const records: FieldRecord[] = [];
  for (let i = 0; i < count; i++) {
    const record = fields.add(16 + i * recordSize);
    records.push({
      name: relative(record.add(8))?.readUtf8String() ?? "",
      mangledTypeName: relative(record.add(4)),
      indirect: (record.readU32() & INDIRECT_CASE) !== 0,
    });
  }
  return records;
}

// What the value witness table of a type's metadata says about its layout
type ValueWitnesses = { table: NativePointer; size: number; alignment: number; extraInhabitants: number };

function valueWitnesses(metadata: NativePointer): ValueWitnesses {
  const table = metadata.sub(Process.pointerSize).readPointer().strip();
  return {
    table,
    size: table.add(64).readU64().toNumber(),
    alignment: (table.add(80).readU32() & 0xff) + 1,
    extraInhabitants: table.add(84).readU32(),
  };
}

const enumTagByMetadata = new Map<string, NativeFunction<number, [NativePointer, NativePointer]>>();
const singlePayloadTagByMetadata = new Map<string, NativeFunction<number, [NativePointer, number, NativePointer]>>();
const projectByMetadata = new Map<string, NativeFunction<void, [NativePointer, NativePointer]>>();

function vwtOf(metadata: NativePointer): NativePointer {
  return metadata.sub(Process.pointerSize).readPointer().strip();
}

// The case of the enum value at `value`: an index into the cases in the order of their tags (see SwiftShape)
export function enumTag(metadata: NativePointer, value: NativePointer): number {
  const key = metadata.toString();
  let getEnumTag = enumTagByMetadata.get(key);
  if (!getEnumTag) {
    const address = vwtOf(metadata).add(88).readPointer().strip();
    getEnumTag = new NativeFunction(address, "uint32", ["pointer", "pointer"]);
    enumTagByMetadata.set(key, getEnumTag);
  }
  return getEnumTag(value, metadata);
}

// A copy of the enum value at `value` with only its payload, without the bits of its case that an enum keeps in bits
// its payloads don't use, e.g. Foundation's `Data._Representation`
export function projectEnumPayload(metadata: NativePointer, value: NativePointer, size: number): NativePointer {
  const copy = Memory.alloc(Math.max(size, Process.pointerSize));
  Memory.copy(copy, value, size);
  const key = metadata.toString();
  let project = projectByMetadata.get(key);
  if (!project) {
    const address = vwtOf(metadata).add(96).readPointer().strip();
    project = new NativeFunction(address, "void", ["pointer", "pointer"]);
    projectByMetadata.set(key, project);
  }
  project(copy, metadata);
  return copy;
}

// Whether the Optional at `value`, whose wrapped type has extra inhabitants, is nil, asked from the wrapped type
let anyObjectMetadata: NativePointer | null | undefined;
let castResultScratch: NativePointer | undefined;

// The value at `value` cast to `AnyObject`, as `value as AnyObject` in Swift: a type that bridges to Objective-C gives
// its object, e.g. a URL its NSURL; any other value type is boxed. The source stays as it is (flags 0); the object is
// retained (+1). null if the cast fails.
export function castToAnyObject(value: NativePointer, metadata: NativePointer): NativePointer | null {
  // `yXl`: the mangled name of AnyObject
  if (anyObjectMetadata === undefined) anyObjectMetadata = metadataOfMangledName(Memory.allocUtf8String("yXl"), NULL, NULL);
  if (!anyObjectMetadata) return null;
  castResultScratch ??= Memory.alloc(Process.pointerSize);
  return swiftRuntime().dynamicCast(castResultScratch, value, metadata, anyObjectMetadata, 0) ? castResultScratch.readPointer() : null;
}

export function isNilByWitness(wrappedMetadata: NativePointer, value: NativePointer): boolean {
  const key = wrappedMetadata.toString();
  let getTag = singlePayloadTagByMetadata.get(key);
  if (!getTag) {
    const address = vwtOf(wrappedMetadata).add(48).readPointer().strip();
    getTag = new NativeFunction(address, "uint32", ["pointer", "uint32", "pointer"]);
    singlePayloadTagByMetadata.set(key, getTag);
  }
  return getTag(value, 1, wrappedMetadata) !== 0;
}

// MetadataKind (include/swift/ABI/MetadataKind.def); a kind above LAST_KIND is the isa pointer of a class
const KIND = {
  class: 0x0,
  struct: 0x200,
  enum: 0x201,
  optional: 0x202,
  foreignClass: 0x203,
  foreignReferenceType: 0x204,
  opaque: 0x300,
  tuple: 0x301,
  function: 0x302,
  existential: 0x303,
  metatype: 0x304,
  objcClassWrapper: 0x305,
  existentialMetatype: 0x306,
};
const LAST_KIND = 0x7ff;

// TargetFunctionTypeFlags: the convention in bits 16-23
const FUNCTION_CONVENTIONS = ["", "@convention(block) ", "@convention(thin) ", "@convention(c) "];
// ExistentialTypeFlags: 0 in this bit is a class-only protocol; the special protocol Error is boxed in one reference
const EXISTENTIAL_ANY_CLASS = 0x80000000;
const EXISTENTIAL_SPECIAL_PROTOCOL_SHIFT = 24;
const SPECIAL_PROTOCOL_ERROR = 1;

// The module of a descriptor is built for library evolution, as Apple's frameworks and the standard library are, but
// not the app's own code. Such a module's structs and enums that aren't `@frozen` are passed by address, their layout
// private to it.
const libraryEvolutionByModule = new Map<string, boolean>();

function isLibraryEvolution(descriptor: NativePointer): boolean {
  const module = findCachedModuleByAddress(descriptor);
  if (!module) return true;
  let result = libraryEvolutionByModule.get(module.path);
  if (result === undefined) libraryEvolutionByModule.set(module.path, (result = !module.path.includes(".app/")));
  return result;
}

// A type's name without its generic arguments, e.g. `Swift.Dictionary.Index` for `Swift.Dictionary<Swift.Int, A>.Index`
function withoutGenericArguments(qualifiedName: string): string {
  let depth = 0;
  let name = "";
  for (const c of qualifiedName) {
    if (c === "<") depth++;
    else if (c === ">") depth--;
    else if (depth === 0) name += c;
  }
  return name;
}

const frozenTypesByModule = new Map<string, Set<string>>();

function isFrozen(qualifiedName: string): boolean {
  const [module, ...names] = withoutGenericArguments(qualifiedName).split(".");
  let set = frozenTypesByModule.get(module);
  if (set === undefined) {
    const list = FROZEN_SWIFT_TYPES[module];
    set = new Set(list ?? []);
    frozenTypesByModule.set(module, set);
  }
  return set.has(names.join("."));
}

// types of these generic standard library structs, by their name without arguments
const ARRAYS = new Set(["Swift.Array", "Swift.ContiguousArray"]);
const HASHED_COLLECTIONS = new Set(["Swift.Set", "Swift.Dictionary"]);
const TYPED_POINTERS = new Set(["Swift.UnsafePointer", "Swift.UnsafeMutablePointer", "Swift.AutoreleasingUnsafeMutablePointer"]);

// guards against a type that contains itself through a chain of value types frooky follows
const MAX_DEPTH = 16;

const layoutsByMetadata = new Map<string, SwiftLayout | null>();
// the types whose layout is being read: a type that contains itself, e.g. in an Array field, gets none inside itself
const layoutsInProgress = new Set<string>();

// The layout of the type of `metadata`, or undefined if frooky can't tell it, e.g. a struct without reflection metadata
export function layoutOfMetadata(metadata: NativePointer, depth = 0): SwiftLayout | undefined {
  const key = metadata.toString();
  if (layoutsByMetadata.has(key)) return layoutsByMetadata.get(key) ?? undefined;
  if (depth > MAX_DEPTH || layoutsInProgress.has(key)) return undefined;
  let layout: SwiftLayout | undefined;
  layoutsInProgress.add(key);
  try {
    layout = readLayout(metadata, depth);
  } catch {
    layout = undefined;
  } finally {
    layoutsInProgress.delete(key);
  }
  layoutsByMetadata.set(key, layout ?? null);
  return layout;
}

function readLayout(metadata: NativePointer, depth: number): SwiftLayout | undefined {
  const kind = metadata.readU64().toNumber();
  if (kind > LAST_KIND || kind === KIND.class) return withMetadata(referenceLayout(typeNameOf(metadata), false), metadata);
  if (kind === KIND.objcClassWrapper || kind === KIND.foreignClass || kind === KIND.foreignReferenceType) {
    return withMetadata(referenceLayout(typeNameOf(metadata), true), metadata);
  }
  const witnesses = valueWitnesses(metadata);
  const name = typeNameOf(metadata);
  const sized = (layout: SwiftLayout | undefined) => (layout && layout.size === witnesses.size ? withMetadata(layout, metadata) : undefined);

  switch (kind) {
    case KIND.struct:
    case KIND.enum:
      return valueTypeLayout(metadata, kind, name, witnesses, depth);
    case KIND.optional: {
      const wrapped = layoutOfMetadata(metadata.add(16).readPointer(), depth + 1);
      return sized(wrapped && optionalLayout(wrapped));
    }
    case KIND.tuple: {
      const count = metadata.add(8).readU64().toNumber();
      const elements: SwiftField[] = [];
      for (let i = 0; i < count; i++) {
        const element = metadata.add(24 + i * 16);
        const layout = layoutOfMetadata(element.readPointer(), depth + 1);
        if (!layout) return undefined;
        elements.push({ offset: element.add(8).readU32(), layout });
      }
      return sized({ typeName: name, ...aggregate(elements, witnesses.size), shape: { kind: "tuple", elements } });
    }
    case KIND.function: {
      const convention = (metadata.add(8).readU32() >> 16) & 0xff;
      const layout = layoutOfTypeName(`${FUNCTION_CONVENTIONS[convention] ?? ""}() -> ()`, () => undefined);
      return sized(layout && { ...layout, typeName: name });
    }
    case KIND.existential: {
      const flags = metadata.add(8).readU32();
      if (((flags >>> EXISTENTIAL_SPECIAL_PROTOCOL_SHIFT) & 0x3f) === SPECIAL_PROTOCOL_ERROR) return sized(referenceLayout(name, false));
      // a class-only protocol: the reference and a witness table per protocol; another one is passed by address
      const parts = (flags & EXISTENTIAL_ANY_CLASS) === 0 ? opaqueParts(witnesses.size) : undefined;
      return { typeName: name, ...pick(witnesses), parts, shape: { kind: "opaque" }, metadata };
    }
    case KIND.metatype:
    case KIND.existentialMetatype:
    case KIND.opaque: {
      // a builtin type, e.g. `Builtin.Int64` in `Swift.Int`
      const float = /^Builtin\.FPIEEE(32|64)$/.test(name);
      const parts = float ? [{ offset: 0, byteLength: witnesses.size, float }] : opaqueParts(witnesses.size);
      return { typeName: name, ...pick(witnesses), parts, shape: { kind: "opaque" }, metadata };
    }
    default:
      return undefined;
  }
}

const pick = ({ size, alignment, extraInhabitants }: ValueWitnesses) => ({ size, alignment, extraInhabitants });

function withMetadata(layout: SwiftLayout, metadata: NativePointer): SwiftLayout {
  return { ...layout, metadata };
}

// A struct or an enum: by name if frooky knows it, by address if its module keeps its layout private, else by its fields
// or cases
function valueTypeLayout(metadata: NativePointer, kind: number, name: string, witnesses: ValueWitnesses, depth: number): SwiftLayout | undefined {
  const known = knownLayout(name);
  if (known) return known.size === witnesses.size ? withMetadata(known, metadata) : undefined;

  const genericArgs = metadata.add(16);
  const generic = /^([\w.]+)</.exec(name)?.[1];
  if (generic && ARRAYS.has(generic)) return withMetadata(arrayLayout(name, layoutOfMetadata(genericArgs.readPointer(), depth + 1)), metadata);
  if (generic && HASHED_COLLECTIONS.has(generic)) return withMetadata(referenceLayout(name, false), metadata);
  if (generic && TYPED_POINTERS.has(generic))
    return withMetadata(
      layoutOfTypeName(name, () => undefined)!,
      metadata,
    );

  const descriptor = metadata.add(8).readPointer().strip();
  // a type imported from C has the layout of its C type, wherever its descriptor is
  const cName = qualifiedTypeName(new TargetTypeContextDescriptor(descriptor));
  const imported = cName?.startsWith("__C.") ?? false;
  if (imported && cName) {
    const knownImported = knownLayout(cName);
    if (knownImported) return knownImported.size === witnesses.size ? withMetadata({ ...knownImported, typeName: name }, metadata) : undefined;
  }
  const records = fieldRecords(descriptor);
  if (!imported && isLibraryEvolution(descriptor) && !isFrozen(name)) {
    // by address; its fields or cases as they are in this version of the library, for the decoders
    const current = records && casesOrFields(metadata, kind, descriptor, name, witnesses, records, depth);
    const resilient = current?.shape.kind === "struct" || current?.shape.kind === "enum" ? current.shape : undefined;
    return { typeName: name, ...pick(witnesses), parts: undefined, shape: { kind: "opaque", ...(resilient && { resilient }) }, metadata };
  }

  // a C enum or option set, e.g. `__C.NSURLRequestCachePolicy` or `__C.NSDataWritingOptions` (a struct of its
  // `rawValue`), is its integer
  const rawValueOnly = records?.length === 1 && records[0].name === "rawValue";
  if (imported && witnesses.size <= 8 && (!records || kind === KIND.enum || rawValueOnly)) {
    return withMetadata(importedIntegerLayout(name, witnesses.size), metadata);
  }
  return records && casesOrFields(metadata, kind, descriptor, name, witnesses, records, depth);
}

function casesOrFields(
  metadata: NativePointer,
  kind: number,
  descriptor: NativePointer,
  name: string,
  witnesses: ValueWitnesses,
  records: FieldRecord[],
  depth: number,
): SwiftLayout | undefined {
  return kind === KIND.struct
    ? structLayout(metadata, descriptor, name, witnesses, records, depth)
    : enumCasesLayout(metadata, descriptor, name, witnesses, records, depth);
}

// A struct's fields at the offsets its metadata lists. Its descriptor (TargetStructDescriptor) has the number of fields
// at 20 and where the offsets are in its metadata, in words, at 24.
function structLayout(
  metadata: NativePointer,
  descriptor: NativePointer,
  name: string,
  witnesses: ValueWitnesses,
  records: FieldRecord[],
  depth: number,
): SwiftLayout | undefined {
  const numFields = descriptor.add(20).readU32();
  const offsetVector = descriptor.add(24).readU32();
  if (numFields !== records.length || (numFields > 0 && offsetVector === 0)) return undefined;
  const fields: SwiftField[] = [];
  for (let i = 0; i < numFields; i++) {
    const record = records[i];
    const fieldMetadata = record.mangledTypeName && metadataOfMangledName(record.mangledTypeName, descriptor, metadata.add(16));
    const layout = fieldMetadata && layoutOfMetadata(fieldMetadata, depth + 1);
    if (!layout) return undefined;
    const offset = metadata.add(offsetVector * Process.pointerSize + i * 4).readU32();
    if (offset + layout.size > witnesses.size) return undefined;
    fields.push({ name: record.name, offset, layout });
  }
  return {
    typeName: name,
    ...aggregate(fields, witnesses.size),
    alignment: witnesses.alignment,
    extraInhabitants: witnesses.extraInhabitants,
    shape: { kind: "struct", fields },
    metadata,
  };
}

// An enum's cases, those with a payload first. Its descriptor (TargetEnumDescriptor) has the number of cases with a
// payload in the low 24 bits at 20, the number of the others at 24.
function enumCasesLayout(
  metadata: NativePointer,
  descriptor: NativePointer,
  name: string,
  witnesses: ValueWitnesses,
  records: FieldRecord[],
  depth: number,
): SwiftLayout | undefined {
  const numPayloadCases = descriptor.add(20).readU32() & 0xffffff;
  const numEmptyCases = descriptor.add(24).readU32();
  const withPayload: SwiftEnumCase[] = [];
  const empty: SwiftEnumCase[] = [];
  for (const record of records) {
    if (!record.mangledTypeName) {
      empty.push({ name: record.name });
      continue;
    }
    const payloadMetadata = metadataOfMangledName(record.mangledTypeName, descriptor, metadata.add(16));
    if (!payloadMetadata) return undefined;
    // an indirect case's payload is in a box: only its type's name is needed
    const payload = record.indirect ? { ...referenceLayout(typeNameOf(payloadMetadata), false) } : layoutOfMetadata(payloadMetadata, depth + 1);
    if (!payload) return undefined;
    withPayload.push({ name: record.name, payload, ...(record.indirect && { indirect: true }) });
  }
  if (withPayload.length !== numPayloadCases || empty.length !== numEmptyCases) return undefined;
  return enumLayout(name, { ...pick(witnesses), metadata }, [...withPayload, ...empty]);
}

// =====================================================================================================================
// Layouts by name
// =====================================================================================================================

const OBJC_CLASS_PREFIX = "__C.";
// whether an Objective-C name, without `__C.`, is a class: an imported C struct or enum has the same prefix
const objcClasses = new Map<string, boolean>();

function isObjcClass(name: string): boolean {
  if (!objcClasses.has(name)) objcClasses.set(name, ObjC.available && ObjC.classes.hasOwnProperty(name));
  return objcClasses.get(name)!;
}

// A type of a loaded module by its qualified name: a class, or a struct or enum by its metadata. A type imported from
// C, e.g. `__C.CGRect`, is looked up by its mangled name `So6CGRectV`, as a struct, else as an enum.
function nominalLayout(typeName: string): SwiftLayout | undefined {
  if (typeName.startsWith(OBJC_CLASS_PREFIX)) {
    const name = typeName.slice(OBJC_CLASS_PREFIX.length);
    if (isObjcClass(name)) return referenceLayout(typeName, true);
    if (!/^\w+$/.test(name)) return undefined;
    for (const kind of ["V", "O"]) {
      const mangled = `So${name.length}${name}${kind}`;
      const metadata = swiftRuntime().getTypeByMangledNameInContext(Memory.allocUtf8String(mangled), mangled.length, NULL, NULL);
      if (!metadata.isNull()) return layoutOfMetadata(metadata);
    }
    return undefined;
  }
  const generic = genericArguments(typeName) !== undefined;
  const entry = generic ? undefined : typeEntryNamed(typeName);
  if (!generic && !entry) return undefined;
  if (entry?.descriptor.getKind() === ContextDescriptorKind.Class) return referenceLayout(typeName, false);
  const metadata = metadataOfTypeName(typeName);
  return metadata ? layoutOfMetadata(metadata) : undefined;
}

const KIND_LETTERS = new Map([
  [ContextDescriptorKind.Class, "C"],
  [ContextDescriptorKind.Struct, "V"],
  [ContextDescriptorKind.Enum, "O"],
]);

// guards against a corrupt parent chain; types are nested a few levels deep
const MAX_NESTING = 32;

// A type's mangled name from its descriptor, e.g. `10Foundation3URLV`, or undefined for a type in an extension or a
// private one, whose descriptor chain has other contexts
export function mangledTypeName(descriptor: NativePointer): string | undefined {
  const parts: string[] = [];
  let context: NativePointer | null = descriptor;
  for (let depth = 0; context && depth < MAX_NESTING; depth++) {
    const kind = new TargetContextDescriptor(context).getKind();
    if (kind === ContextDescriptorKind.Module) {
      const module = new TargetModuleContextDescriptor(context).name;
      const prefix = module === "Swift" ? "s" : module === "__C" ? "So" : `${module.length}${module}`;
      return [prefix, ...parts].join("");
    }
    const letter = KIND_LETTERS.get(kind);
    if (!letter) return undefined;
    const name = new TargetTypeContextDescriptor(context).name;
    if (!/^\w+$/.test(name)) return undefined;
    parts.unshift(`${name.length}${name}${letter}`);
    const parent: NativePointer | undefined = (new TargetContextDescriptor(context).parent as TargetContextDescriptor["parent"] | null)?.get();
    context = parent && !parent.isNull() ? parent.strip() : null;
  }
  return undefined;
}

// The mangled name of a struct, enum or class of a loaded module by its qualified name, with its generic arguments,
// e.g. `s5RangeVys3IntVG` for `Swift.Range<Swift.Int>`, or undefined for another type, e.g. a tuple or a protocol
function mangledNameOf(typeName: string): string | undefined {
  const [base, args] = genericArguments(typeName) ?? [typeName, []];
  const descriptor = args.length > 0 ? genericTypeDescriptorNamed(base) : typeEntryNamed(base)?.descriptor.handle;
  const mangled = descriptor && mangledTypeName(descriptor);
  if (!mangled || args.length === 0) return mangled;
  const mangledArgs = args.map((arg) => mangledNameOf(arg.trim()));
  return mangledArgs.every((arg) => arg !== undefined) ? `${mangled}y${mangledArgs.join("")}G` : undefined;
}

const metadataByName = new Map<string, NativePointer | null>();

// The metadata of a struct, enum or class of a loaded module by its qualified name: from its access function, or, for a
// generic type, e.g. `Swift.Range<Swift.Int>`, from the Swift runtime by its mangled name, which finds the conformances
// its generic arguments need
export function metadataOfTypeName(typeName: string): NativePointer | undefined {
  if (!metadataByName.has(typeName)) {
    let metadata: NativePointer | null = null;
    if (genericArguments(typeName)) {
      const mangled = mangledNameOf(typeName);
      metadata = mangled ? metadataOfMangledName(Memory.allocUtf8String(mangled), NULL, NULL) : null;
    } else {
      const entry = typeEntryNamed(typeName);
      // request 0: complete metadata
      const accessed = entry ? new NativeFunction(entry.descriptor.accessFunctionPointer, "pointer", ["uint64"])(0) : NULL;
      metadata = accessed.isNull() ? null : accessed;
    }
    metadataByName.set(typeName, metadata);
  }
  return metadataByName.get(typeName) ?? undefined;
}

const layoutsByName = new Map<string, SwiftLayout | null>();

// The layout of a type by a demangled name of it, e.g. `Swift.Optional<MyApp.Point>`, or undefined if frooky doesn't
// know it
export function swiftLayoutOf(typeName: string): SwiftLayout | undefined {
  if (!layoutsByName.has(typeName)) {
    let layout: SwiftLayout | undefined;
    try {
      layout = layoutOfTypeName(typeName, nominalLayout);
    } catch {
      layout = undefined;
    }
    layoutsByName.set(typeName, layout ?? null);
  }
  return layoutsByName.get(typeName) ?? undefined;
}
