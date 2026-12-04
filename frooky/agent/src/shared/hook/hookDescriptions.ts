import { InputFrookyConfig } from "../frookyConfig";
import { describeNativeTarget } from "../inputParsing/inputNativeHookCollection";
import { describeObjcTarget } from "../inputParsing/inputObjcHookCollection";
import { describeSwiftTarget } from "../inputParsing/inputSwiftHookCollection";
import { plural } from "../utils";

// Reported to the host while hooks resolve: installed hooks (one per overload or function), classes and
// modules still being looked up, classes and modules waited for after the lookups at targetReady, and declarations
// whose method, symbol or offset wasn't found.
export type HookProgress = { hooked: number; resolving: number; waiting: number; notFound: number };

// One row of the host's hook statistics (`s` key): a hook declaration, or for an installed one each method or function
// it hooks. `target` is e.g. `com.example.Foo.bar` or `libfoo.so!open`, `declaration` the declared target, e.g. the
// wildcard pattern `com.example.*.get*` that matched `target`, `waitsFor` the class or module it waits for,
// `overloads` how many overloads of `target` a method hook declaration hooks (null for native hooks), `events` how many
// events these recorded, `filtered` how many calls their callerFilter or argFilters dropped, and `decodeMs` the
// milliseconds spent decoding the values of the recorded events. `alsoHookedBy` are the other hook declarations that
// hook `target` too, see AlsoHookedBy.
export type HookStatistic = {
  config: string;
  target: string;
  declaration: string;
  state: "resolving" | "waiting" | "installed" | "notFound";
  waitsFor: string;
  overloads: number | null;
  events: number;
  filtered: number;
  decodeMs: number;
  alsoHookedBy: AlsoHookedBy[];
};

// Another hook declaration that hooks the same function or overloads, each call of which it records as an event of its
// own: its config, its declared target and the target it hooks them under, e.g. `libc.so!memmove` for `libc.so!memcpy`,
// which are one function in some libcs. `overloads` is how many overloads of the Java method it hooks too (null for
// native hooks).
export type AlsoHookedBy = { config: string; declaration: string; target: string; overloads: number | null };

// Installed hooks (one per overload or function), declarations waiting for their class or module, and
// declarations whose method, symbol or offset wasn't found.
export type HookedSummary = {
  hookedMethods: number;
  hookedFunctions: number;
  waiting: number;
  notFound: number;
};

// Counted in hook declarations, except for the HookedSummary counts.
export type LoadSummary = HookedSummary & {
  added: number;
  updated: number;
  removed: number;
  retried: number;
  unchanged: number;
};

// The host uses the hook file path as config id, e.g. `/tmp/hooks.yaml` -> `hooks.yaml`.
export function configLabel(configId: string): string {
  return configId.split(/[\\/]/).pop() || configId;
}

// Names a config in log messages: the hook file name, else the metadata name.
export function describeConfig(inputFrookyConfig: InputFrookyConfig, configId?: string): string {
  return configId !== undefined ? configLabel(configId) : (inputFrookyConfig.metadata?.name ?? "frooky config");
}

// The fields of a normalized hook declaration of any kind that name what it hooks
type DeclarationFields = {
  javaClass?: string;
  classLoader?: string;
  objcClass?: string;
  swiftType?: string;
  swiftKind?: string;
  method?: string;
  module?: string;
  symbol?: string;
  offset?: string;
};

function declarationFields(inputHook: unknown): DeclarationFields {
  return (typeof inputHook === "object" && inputHook !== null ? inputHook : {}) as DeclarationFields;
}

// The class or module a hook declaration waits for, e.g. `java:com.example.Foo`.
export function lookupOf(kind: string, inputHook: unknown): string | undefined {
  const hook = declarationFields(inputHook);
  const lookup = hook.javaClass ?? hook.objcClass ?? hook.swiftType ?? hook.module;
  if (!lookup) return undefined;
  return hook.classLoader ? `${kind}:${lookup}@${hook.classLoader}` : `${kind}:${lookup}`;
}

// e.g. `Java class 'com.example.Foo'`, `Objective-C class 'NSURL'`, `Swift struct 'MyApp.Credentials'`, `Module
// 'libfoo.so'` or `Module matching 'libfoo*.so'`
export function describeLookup(inputHook: unknown): string {
  const hook = declarationFields(inputHook);
  const matching = (name: string) => (name.includes("*") ? `matching '${name}'` : `'${name}'`);
  if (hook.javaClass) return `Java class '${hook.javaClass}'${hook.classLoader ? ` from class loader '${hook.classLoader}'` : ""}`;
  if (hook.objcClass) return `Objective-C class ${matching(hook.objcClass)}`;
  if (hook.swiftType) return `Swift ${hook.swiftKind ?? "type"} ${matching(hook.swiftType)}`;
  return `Module ${matching(hook.module ?? "")}`;
}

// e.g. `com.example.Foo.bar`, `-[NSURL absoluteString]` or `libfoo.so!open`
export function describeInputHook(inputHook: unknown): string {
  const target = targetOf("", inputHook);
  return target ? target.slice(1) : JSON.stringify(inputHook);
}

// The method or symbol a hook declaration targets, e.g. `java:com.example.Foo.bar`. Changing other
// properties (overloads, settings, ...) keeps the target, so a reload reports the declaration as updated.
export function targetOf(kind: string, inputHook: unknown): string | undefined {
  const hook = declarationFields(inputHook);
  if (hook.javaClass && hook.method) return `${kind}:${hook.javaClass}.${hook.method}`;
  if (hook.objcClass && hook.method) return `${kind}:${describeObjcTarget(hook.objcClass, hook.method)}`;
  if (hook.swiftType && hook.method) return `${kind}:${describeSwiftTarget(hook.swiftType, hook.method)}`;
  if (hook.module && (hook.symbol || hook.offset)) return `${kind}:${describeNativeTarget(hook.module, hook)}`;
  return undefined;
}

// e.g. `hooked 2 methods and 1 function, 1 waiting, 3 not found`
export function describeHooked({ hookedMethods, hookedFunctions, waiting, notFound }: HookedSummary): string {
  const hooked: string[] = [];
  if (hookedMethods > 0) hooked.push(plural(hookedMethods, "method"));
  if (hookedFunctions > 0) hooked.push(plural(hookedFunctions, "function"));
  const parts = [hooked.length > 0 ? `hooked ${hooked.join(" and ")}` : "hooked nothing"];
  if (waiting > 0) parts.push(`${waiting} waiting`);
  if (notFound > 0) parts.push(`${notFound} not found`);
  return parts.join(", ");
}

// e.g. `1 new, 1 updated, 1 removed, 3 unchanged; hooked 2 methods`. The part after the semicolon
// covers the new, updated and retried declarations.
export function describeLoad(summary: LoadSummary): string {
  const { added, updated, removed, retried, unchanged } = summary;
  const changes: string[] = [];
  if (added > 0) changes.push(`${added} new`);
  if (updated > 0) changes.push(`${updated} updated`);
  if (removed > 0) changes.push(`${removed} removed`);
  if (retried > 0) changes.push(`${retried} retried`);
  if (changes.length === 0) return "no changes";
  if (unchanged > 0) changes.push(`${unchanged} unchanged`);
  const text = changes.join(", ");
  return added + updated + retried > 0 ? `${text}; ${describeHooked(summary)}` : text;
}
