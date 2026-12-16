import Swift, { SwiftTypeFacade } from "frida-swift-bridge";
import { moduleRegistry } from "../../gum/moduleRegistry";
import { SwiftTypeKind } from "../../shared/hook/hookDeclaration";
import { FROZEN_SWIFT_TYPES } from "./frozenSwiftTypes";

export type SwiftType = SwiftTypeFacade;

export type TypeEntry = {
  kind: SwiftTypeKind;
  qualifiedName: string;
  leafName: string;
  names: string[];
  module: Module;
  type: SwiftType;
};

const KINDS: readonly SwiftTypeKind[] = ["class", "struct", "enum"];
const VALID_KINDS = new Set<string>(KINDS);

const typeEntries = new Map<SwiftTypeKind, TypeEntry[]>(KINDS.map((k) => [k, []]));
const typeEntriesBySuffix = new Map<SwiftTypeKind, Map<string, TypeEntry[]>>(KINDS.map((k) => [k, new Map()]));
const typeEntriesByModule = new Map<string, TypeEntry[]>();
let typeIndexBuilt = false;

export function typeNameSuffixes(qualifiedName: string): string[] {
  const parts = qualifiedName.split(".");
  return parts.map((_, i) => parts.slice(i).join("."));
}

function addTypeEntry(facade: SwiftType, module: Module, moduleEntries: TypeEntry[]): void {
  const rawKind = facade.$type.kind;
  if (!VALID_KINDS.has(rawKind)) return;
  const kind = rawKind as SwiftTypeKind;
  const qualifiedName = facade.$type.name;
  if (!qualifiedName) return;
  const names = typeNameSuffixes(qualifiedName);
  const leafName = names[names.length - 1];
  const entry: TypeEntry = { kind, qualifiedName, leafName, names, module, type: facade };
  typeEntries.get(kind)!.push(entry);
  moduleEntries.push(entry);
  const suffixMap = typeEntriesBySuffix.get(kind)!;
  for (const name of names) {
    let list = suffixMap.get(name);
    if (!list) {
      list = [];
      suffixMap.set(name, list);
    }
    list.push(entry);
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

export function indexModules(modules: readonly Module[]): void {
  seedFrozenSdkTypes();
  const unindexed = modules.filter((module) => !typeEntriesByModule.has(module.path));
  if (unindexed.length === 0) return;
  const swiftModulePaths = new Set<string>();
  for (const image of Swift.images()) swiftModulePaths.add(image.path);
  for (const module of unindexed) {
    const moduleEntries: TypeEntry[] = [];
    typeEntriesByModule.set(module.path, moduleEntries);
    if (!swiftModulePaths.has(module.path)) continue;
    try {
      for (const facade of Swift.enumerateTypes(module)) {
        addTypeEntry(facade, module, moduleEntries);
      }
    } catch {
      // Module may have been unloaded concurrently.
    }
  }
}

export function refreshTypeIndex(): void {
  typeIndexBuilt = true;
  indexModules([...moduleRegistry.modules()]);
}

function ensureTypeIndex(): void {
  if (!typeIndexBuilt) refreshTypeIndex();
}

export function typeEntriesOf(kind: SwiftTypeKind, modules?: readonly Module[]): readonly TypeEntry[] {
  ensureTypeIndex();
  if (!modules) return typeEntries.get(kind)!;
  indexModules(modules);
  return modules.flatMap((module) => (typeEntriesByModule.get(module.path) ?? []).filter((entry) => entry.kind === kind));
}

export function typeEntriesMatchingName(kind: SwiftTypeKind, declaredName: string): readonly TypeEntry[] {
  ensureTypeIndex();
  return typeEntriesBySuffix.get(kind)!.get(declaredName) ?? [];
}
