import Swift from "frida-swift-bridge";
import {
  ContextDescriptor,
  ContextDescriptorKind,
  enumerateTypeContextDescriptors,
  swiftClasses,
  swiftEnums,
  swiftStructs,
} from "frida-swift-bridge/abi";
import { moduleRegistry } from "../../gum/moduleRegistry";
import { SwiftTypeKind } from "../../shared/hook/hookDeclaration";
import { compileNamePattern } from "../../shared/utils";
import { FROZEN_SWIFT_TYPES } from "./frozenSwiftTypes";

export type TypeEntry = {
  kind: SwiftTypeKind;
  qualifiedName: string;
  leafName: string;
  names: string[];
  module: Module;
};

const typeEntriesByModule = new Map<string, TypeEntry[]>();
let unloadSubscribed = false;

export function typeNameSuffixes(qualifiedName: string): string[] {
  const parts = qualifiedName.split(".");
  return parts.map((_, i) => parts.slice(i).join("."));
}

function descriptorKind(descriptor: ContextDescriptor): SwiftTypeKind | undefined {
  switch (descriptor.kind) {
    case ContextDescriptorKind.Class:
      return "class";
    case ContextDescriptorKind.Struct:
      return "struct";
    case ContextDescriptorKind.Enum:
      return "enum";
    default:
      return undefined;
  }
}

function toTypeEntry(descriptor: ContextDescriptor, kind: SwiftTypeKind, module: Module): TypeEntry | undefined {
  const qualifiedName = descriptor.fullTypeName;
  if (!qualifiedName) return undefined;
  const names = typeNameSuffixes(qualifiedName);
  return { kind, qualifiedName, leafName: names[names.length - 1], names, module };
}

function swiftDescriptorsOfKind(kind: SwiftTypeKind, filter: string): Generator<ContextDescriptor> {
  switch (kind) {
    case "class":
      return swiftClasses(filter);
    case "struct":
      return swiftStructs(filter);
    case "enum":
      return swiftEnums(filter);
  }
}

// A binary doesn't record which public structs of a library are `@frozen`, so without this list the bridge passes
// some `@frozen` structs of Apple's frameworks by address instead of in registers.
let frozenTypesSeeded = false;

export function seedFrozenSdkTypes(): void {
  if (frozenTypesSeeded) return;
  frozenTypesSeeded = true;
  for (const [module, names] of Object.entries(FROZEN_SWIFT_TYPES)) {
    for (const name of names) {
      Swift.markFrozen(`${module}.${name}`);
    }
  }
}

function ensureUnloadTracked(): void {
  if (unloadSubscribed) return;
  unloadSubscribed = true;
  moduleRegistry.onUnloadSync((module) => typeEntriesByModule.delete(`${module.path}@${module.base}`));
}

// Reads `__swift5_types` and `__swift5_types2` directly for late-loaded modules so `ApiResolver("swift")` does not
// re-index every image in the process on each module load.
function entriesInModule(module: Module): readonly TypeEntry[] {
  ensureUnloadTracked();
  const key = `${module.path}@${module.base}`;
  let entries = typeEntriesByModule.get(key);
  if (!entries) {
    seedFrozenSdkTypes();
    const scanned: TypeEntry[] = [];
    try {
      for (const ptr of enumerateTypeContextDescriptors(module)) {
        const descriptor = new ContextDescriptor(ptr);
        const kind = descriptorKind(descriptor);
        if (!kind) continue;
        const entry = toTypeEntry(descriptor, kind, module);
        if (entry) scanned.push(entry);
      }
    } catch {
      // Module may have been unloaded concurrently.
      return scanned;
    }
    entries = scanned;
    typeEntriesByModule.set(key, entries);
  }
  return entries;
}

// The resolver spells nested types in cross-module extensions as `(extension in M):Outer<A>.Inner`; allowing `*`
// before each `.` and before the first segment matches qualified names, suffixes, and generic outer contexts in C.
function resolverFiltersFor(declaredName: string): string[] {
  if (declaredName.includes("*")) {
    return [`*${declaredName.replace(/\./g, "*.")}`.replace(/\*+/g, "*")];
  }
  const base = declaredName.replace(/\./g, "*.");
  return [base, `*.${base}`, `*:${base}`];
}

// Matches qualified names or dot-separated suffixes (e.g. MD5 matches CryptoKit.Insecure.MD5).
export function findSwiftTypes(kind: SwiftTypeKind, declaredName: string, addedModules?: readonly Module[]): Map<string, TypeEntry> {
  const found = new Map<string, TypeEntry>();
  const isPattern = declaredName.includes("*");
  const matches = isPattern
    ? (() => {
        const pattern = compileNamePattern(declaredName);
        return (names: readonly string[]) => names.some((name) => pattern.test(name));
      })()
    : (names: readonly string[]) => names.includes(declaredName);

  if (addedModules) {
    for (const module of addedModules) {
      for (const entry of entriesInModule(module)) {
        if (entry.kind === kind && matches(entry.names)) found.set(entry.qualifiedName, entry);
      }
    }
    return found;
  }

  seedFrozenSdkTypes();
  const seenHandles = new Set<string>();
  for (const filter of resolverFiltersFor(declaredName)) {
    for (const descriptor of swiftDescriptorsOfKind(kind, filter)) {
      const handleKey = descriptor.handle.toString();
      if (seenHandles.has(handleKey)) continue;
      seenHandles.add(handleKey);
      const qualifiedName = descriptor.fullTypeName;
      if (!qualifiedName || found.has(qualifiedName)) continue;
      const names = typeNameSuffixes(qualifiedName);
      if (!matches(names)) continue;
      const module = moduleRegistry.findByAddress(descriptor.handle.strip());
      if (!module) continue;
      found.set(qualifiedName, { kind, qualifiedName, leafName: names[names.length - 1], names, module });
    }
  }
  return found;
}
