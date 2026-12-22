import type { LoadedHookEntry } from "./configDiff";
import { diffConfig } from "./configDiff";
import type { HookKindMeta } from "./hookKind";
import { describeLookupName } from "./hookKind";
import { describeNativeTarget } from "../inputParsing/inputNativeHookCollection";
import { describeObjcTarget } from "../inputParsing/inputObjcHookCollection";
import { describeSwiftTarget } from "../inputParsing/inputSwiftHookCollection";

const javaKind: HookKindMeta<{ javaClass: string; classLoader?: string; method: string }> = {
  kind: "java",
  name: "Java",
  hooksMethods: true,
  describeTarget: (hook) => `${hook.javaClass}.${hook.method}`,
  lookupKey: (hook) => (hook.classLoader ? `${hook.javaClass}@${hook.classLoader}` : hook.javaClass),
  describeLookup: (hook) => `Java class '${hook.javaClass}'${hook.classLoader ? ` from class loader '${hook.classLoader}'` : ""}`,
};

const objcKind: HookKindMeta<{ objcClass: string; method: string }> = {
  kind: "objc",
  name: "Objective-C",
  hooksMethods: true,
  describeTarget: (hook) => describeObjcTarget(hook.objcClass, hook.method),
  lookupKey: (hook) => hook.objcClass,
  describeLookup: (hook) => `Objective-C class ${describeLookupName(hook.objcClass)}`,
};

const swiftKind: HookKindMeta<{ swiftType: string; swiftKind: string; method: string }> = {
  kind: "swift",
  name: "Swift",
  hooksMethods: true,
  describeTarget: (hook) => describeSwiftTarget(hook.swiftType, hook.method),
  lookupKey: (hook) => hook.swiftType,
  describeLookup: (hook) => `Swift ${hook.swiftKind} ${describeLookupName(hook.swiftType)}`,
};

const nativeKind: HookKindMeta<{ module: string; symbol?: string; offset?: string }> = {
  kind: "native",
  name: "native",
  hooksMethods: false,
  describeTarget: (hook) => describeNativeTarget(hook.module, hook),
  lookupKey: (hook) => hook.module,
  describeLookup: (hook) => `Module ${describeLookupName(hook.module)}`,
};

function byKind(javaHooks: unknown[], nativeHooks: unknown[]): Map<HookKindMeta, unknown[]> {
  return new Map<HookKindMeta, unknown[]>([
    [javaKind, javaHooks],
    [nativeKind, nativeHooks],
  ]);
}

const fooBar = { javaClass: "com.example.Foo", method: "bar" };
const fooBaz = { javaClass: "com.example.Foo", method: "baz" };
const open = { module: "libc.so", symbol: "open" };

// the entries of a first load, with every entry in `state`
function loaded(javaHooks: unknown[], nativeHooks: unknown[], state: LoadedHookEntry["state"] = "installed"): Map<string, LoadedHookEntry> {
  const { entries } = diffConfig(undefined, byKind(javaHooks, nativeHooks), false);
  for (const entry of entries.values()) entry.state = state;
  return entries;
}

describe("diffConfig()", () => {
  it("resolves every declaration of a first load", () => {
    const diff = diffConfig(undefined, byKind([fooBar], [open]), false);

    expect(diff.toResolve.get("java")!.map(({ declaration }) => declaration)).toEqual([fooBar]);
    expect(diff.toResolve.get("native")!.map(({ declaration }) => declaration)).toEqual([open]);
    expect(diff.added).toBe(2);
    expect(diff.removedEntries).toEqual([]);
  });

  it("describes a new entry by its kind, target and the class or module it waits for", () => {
    const [entry] = diffConfig(undefined, byKind([], [open]), false).entries.values();

    expect(entry).toEqual({
      kind: "native",
      hooksMethods: false,
      state: "resolving",
      target: "libc.so!open",
      declaredTarget: { module: "libc.so", symbol: "open" },
      lookup: "native:libc.so",
      waitsFor: "Module 'libc.so'",
    });
  });

  it("keeps the entries of unchanged declarations", () => {
    const previous = loaded([fooBar], [open]);
    const diff = diffConfig(previous, byKind([fooBar], [open]), false);

    expect(diff.unchanged).toBe(2);
    expect(diff.toResolve.get("java")!).toEqual([]);
    expect(diff.toResolve.get("native")!).toEqual([]);
    expect([...diff.entries.values()]).toEqual([...previous.values()]);
  });

  it("returns the removed entries with their kind and previous state", () => {
    const previous = loaded([fooBar], [open]);
    const diff = diffConfig(previous, byKind([fooBar], []), false);

    expect(diff.removed).toBe(1);
    expect(diff.removedEntries.map(({ kind, state }) => [kind, state])).toEqual([["native", "installed"]]);
  });

  it("counts a declaration that replaces one with the same target as updated", () => {
    const previous = loaded([fooBar], []);
    const diff = diffConfig(previous, byKind([{ ...fooBar, params: [] }], []), false);

    expect(diff.updated).toBe(1);
    expect(diff.added).toBe(0);
    expect(diff.removed).toBe(0);
    expect(diff.removedEntries).toHaveLength(1);
  });

  it("retries only declarations that were not found, keeping their entries", () => {
    const previous = new Map([...loaded([fooBar], []), ...loaded([fooBaz], [], "notFound")]);
    const diff = diffConfig(previous, byKind([fooBar, fooBaz], []), true);

    expect(diff.retried).toBe(1);
    expect(diff.unchanged).toBe(1);
    expect(diff.toResolve.get("java")!.map(({ declaration }) => declaration)).toEqual([fooBaz]);
    expect(diff.removedEntries).toEqual([]);
  });

  it("does not retry not found declarations without retryNotFound", () => {
    const diff = diffConfig(loaded([fooBaz], [], "notFound"), byKind([fooBaz], []), false);

    expect(diff.unchanged).toBe(1);
    expect(diff.toResolve.get("java")!).toEqual([]);
  });

  it("skips duplicate declarations", () => {
    const diff = diffConfig(undefined, byKind([fooBar, { ...fooBar }], []), false);

    expect(diff.entries.size).toBe(1);
    expect(diff.added).toBe(1);
  });

  it("does not change the state of previous entries", () => {
    const previous = loaded([fooBaz], [open], "notFound");
    diffConfig(previous, byKind([fooBaz], []), true);

    expect([...previous.values()].map(({ state }) => state)).toEqual(["notFound", "notFound"]);
  });

  it("keeps the declarations of each kind apart", () => {
    const objcHook = { objcClass: "NSUserDefaults", method: "-setObject:forKey:" };
    const swiftHook = { swiftType: "MyApp.LoginViewModel", swiftKind: "class", method: "authenticate" };
    const declarationsByKind = new Map<HookKindMeta, unknown[]>([
      [objcKind, [objcHook]],
      [swiftKind, [swiftHook]],
      [nativeKind, [open]],
    ]);
    const diff = diffConfig(undefined, declarationsByKind, false);

    expect(diff.toResolve.get("objc")!.map(({ declaration }) => declaration)).toEqual([objcHook]);
    expect(diff.toResolve.get("swift")!.map(({ declaration }) => declaration)).toEqual([swiftHook]);
    expect([...diff.entries.values()].map(({ kind, target }) => [kind, target])).toEqual([
      ["objc", "-[NSUserDefaults setObject:forKey:]"],
      ["swift", "MyApp.LoginViewModel.authenticate"],
      ["native", "libc.so!open"],
    ]);
  });
});
