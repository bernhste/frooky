import { diffConfig, LoadedHookEntry } from "./configDiff";
import { HookKind } from "./hook";

function byKind(javaHooks: unknown[], nativeHooks: unknown[]): Map<HookKind, unknown[]> {
  return new Map<HookKind, unknown[]>([
    ["java", javaHooks],
    ["native", nativeHooks],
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

    expect(diff.toResolve.get("java")!.map(({ inputHook }) => inputHook)).toEqual([fooBar]);
    expect(diff.toResolve.get("native")!.map(({ inputHook }) => inputHook)).toEqual([open]);
    expect(diff.added).toBe(2);
    expect(diff.removedEntries).toEqual([]);
  });

  it("describes a new entry by its target and the class or module it waits for", () => {
    const [entry] = diffConfig(undefined, byKind([], [open]), false).entries.values();

    expect(entry).toEqual({ state: "resolving", target: "native:libc.so!open", lookup: "native:libc.so", waitsFor: "Module 'libc.so'" });
  });

  it("keeps the entries of unchanged declarations", () => {
    const previous = loaded([fooBar], [open]);
    const diff = diffConfig(previous, byKind([fooBar], [open]), false);

    expect(diff.unchanged).toBe(2);
    expect(diff.toResolve.get("java")!).toEqual([]);
    expect(diff.toResolve.get("native")!).toEqual([]);
    expect([...diff.entries.values()]).toEqual([...previous.values()]);
  });

  it("returns the removed entries with their previous state", () => {
    const previous = loaded([fooBar], [open]);
    const diff = diffConfig(previous, byKind([fooBar], []), false);

    expect(diff.removed).toBe(1);
    expect(diff.removedEntries.map(({ fingerprint }) => fingerprint.split(":")[0])).toEqual(["native"]);
    expect(diff.removedEntries[0].entry.state).toBe("installed");
  });

  it("counts a declaration that replaces one with the same target as updated", () => {
    const previous = loaded([fooBar], []);
    const diff = diffConfig(previous, byKind([{ ...fooBar, overloads: [{ params: [] }] }], []), false);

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
    expect(diff.toResolve.get("java")!.map(({ inputHook }) => inputHook)).toEqual([fooBaz]);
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
    const hooksByKind = new Map<HookKind, unknown[]>([
      ["objc", [objcHook]],
      ["swift", [swiftHook]],
      ["native", [open]],
    ]);
    const diff = diffConfig(undefined, hooksByKind, false);

    expect(diff.toResolve.get("objc")!.map(({ inputHook }) => inputHook)).toEqual([objcHook]);
    expect(diff.toResolve.get("swift")!.map(({ inputHook }) => inputHook)).toEqual([swiftHook]);
    expect([...diff.entries.keys()].map((fingerprint) => fingerprint.split(":")[0])).toEqual(["objc", "swift", "native"]);
    expect([...diff.entries.values()].map(({ target }) => target)).toEqual([
      "objc:-[NSUserDefaults setObject:forKey:]",
      "swift:MyApp.LoginViewModel.authenticate",
      "native:libc.so!open",
    ]);
  });
});
