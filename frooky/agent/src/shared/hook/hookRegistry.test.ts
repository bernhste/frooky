import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../defaultValues";
import type { LoadedHookEntry } from "./configDiff";
import type { Hook, HookKind } from "./hook";
import { countRecordedCall } from "./hook";
import type { HookLookup } from "./hookRegistry";
import { HookRegistry } from "./hookRegistry";

function fakeHook(): Hook {
  return { hookSettings: DEFAULT_HOOK_SETTINGS, decoderSettings: DEFAULT_BASE_DECODER_SETTINGS };
}

function javaEntry(state: LoadedHookEntry["state"], overrides: Partial<LoadedHookEntry> = {}): LoadedHookEntry {
  return {
    kind: "java",
    hooksMethods: true,
    state,
    target: "com.example.Foo.bar",
    declaredTarget: { javaClass: "com.example.Foo", method: "bar" },
    lookup: "java:com.example.Foo",
    waitsFor: "Java class 'com.example.Foo'",
    ...overrides,
  };
}

function nativeEntry(state: LoadedHookEntry["state"], overrides: Partial<LoadedHookEntry> = {}): LoadedHookEntry {
  return {
    kind: "native",
    hooksMethods: false,
    state,
    target: "libfoo.so!open",
    declaredTarget: { module: "libfoo.so", symbol: "open" },
    lookup: "native:libfoo.so",
    waitsFor: "Module 'libfoo.so'",
    ...overrides,
  };
}

function entries(...list: LoadedHookEntry[]): Map<string, LoadedHookEntry> {
  return new Map(list.map((e, i) => [`${e.kind}:${i}`, e]));
}

// a hook manager that has installed the hooks of `targets` on their targets: hooks with the same target share it
function lookupOf(targets: Map<Hook, string>): (kind: HookKind) => HookLookup {
  const lookup: HookLookup = {
    describeInstalledHook: (hook) => targets.get(hook),
    otherHooksOnSameFunction: (hook) => [...targets.keys()].filter((other) => other !== hook && targets.get(other) === targets.get(hook)),
  };
  return () => lookup;
}

describe("HookRegistry", () => {
  it("returns the config id, or a new one for a config without one", () => {
    const registry = new HookRegistry();

    expect(registry.idOf("/tmp/hooks.yaml")).toBe("/tmp/hooks.yaml");
    expect(registry.idOf()).toBe("#1");
    expect(registry.idOf()).toBe("#2");
  });

  it("counts installed hooks, and resolving and waiting declarations once per class or module", () => {
    const registry = new HookRegistry();
    registry.set(
      "a.yaml",
      entries(
        javaEntry("installed", { hookedCount: 2 }),
        javaEntry("resolving", { lookup: "java:com.example.Foo" }),
        javaEntry("resolving", { lookup: "java:com.example.Foo" }),
        nativeEntry("waiting", { lookup: "native:libfoo.so" }),
        javaEntry("notFound"),
        javaEntry("removed", { hookedCount: 5 }),
      ),
    );
    registry.set("b.yaml", entries(javaEntry("installed", { hookedCount: 1 }), javaEntry("resolving", { lookup: "java:com.example.Bar" })));

    expect(registry.progress()).toEqual({ hooked: 3, resolving: 2, waiting: 1, notFound: 1 });
  });

  it("summarizes each installed hook with its calls, and each declaration without a hook with its state", () => {
    const registry = new HookRegistry();
    const [first, second, untagged] = [fakeHook(), fakeHook(), fakeHook()];
    first.hookFile = "rule-a";
    second.hookFile = "rule-a";
    countRecordedCall(first, 1);
    countRecordedCall(first, 1);
    second.filteredCalls = 3;
    registry.set(
      "rules/a.yaml",
      entries(
        javaEntry("installed", { hooks: [first, second] }),
        nativeEntry("waiting"),
        javaEntry("resolving"),
        javaEntry("notFound", { declaredTarget: { javaClass: "com.example.Foo", method: "gone" } }),
        javaEntry("removed", { hooks: [fakeHook()] }),
      ),
    );
    registry.setHookFile("rules/a.yaml", "rule-a");
    registry.set("rules/b.yaml", entries(nativeEntry("installed", { hooks: [untagged, fakeHook()] })));
    registry.setHookFile("rules/b.yaml", "rules/b.yaml");
    const targets = new Map<Hook, Record<string, unknown>>([
      [first, { javaClass: "com.example.Foo", method: "bar", params: [] }],
      [second, { javaClass: "com.example.Foo", method: "bar", params: ["int"] }],
      [untagged, { module: "libfoo.so", symbol: "open" }],
    ]);

    expect(registry.summary((_kind, hook) => targets.get(hook))).toEqual([
      {
        hookFile: "rule-a",
        kind: "java",
        target: { javaClass: "com.example.Foo", method: "bar", params: [] },
        state: "hooked",
        recorded: 2,
        filtered: 0,
      },
      {
        hookFile: "rule-a",
        kind: "java",
        target: { javaClass: "com.example.Foo", method: "bar", params: ["int"] },
        state: "hooked",
        recorded: 0,
        filtered: 3,
      },
      {
        hookFile: "rule-a",
        kind: "native",
        target: { module: "libfoo.so", symbol: "open" },
        state: "waiting",
        recorded: 0,
        filtered: 0,
        waitsFor: "Module 'libfoo.so'",
      },
      {
        hookFile: "rule-a",
        kind: "java",
        target: { javaClass: "com.example.Foo", method: "bar" },
        state: "waiting",
        recorded: 0,
        filtered: 0,
        waitsFor: "Java class 'com.example.Foo'",
      },
      { hookFile: "rule-a", kind: "java", target: { javaClass: "com.example.Foo", method: "gone" }, state: "notFound", recorded: 0, filtered: 0 },
      { hookFile: "rules/b.yaml", kind: "native", target: { module: "libfoo.so", symbol: "open" }, state: "hooked", recorded: 0, filtered: 0 },
    ]);
  });

  it("reports the statistics of every declaration that isn't removed", () => {
    const registry = new HookRegistry();
    const hooks = [fakeHook(), fakeHook()];
    registry.set(
      "/tmp/hooks.yaml",
      entries(
        javaEntry("installed", { target: "com.example.Foo.bar", hooks, hookedCount: 2 }),
        nativeEntry("waiting", { target: "libfoo.so!open", waitsFor: "Module 'libfoo.so'" }),
        javaEntry("removed", { target: "com.example.Foo.baz" }),
      ),
    );
    countRecordedCall(hooks[0], 3);
    countRecordedCall(hooks[0], 1);
    countRecordedCall(hooks[1], 2);

    expect(registry.statistics()).toEqual([
      {
        config: "hooks.yaml",
        target: "com.example.Foo.bar",
        declaration: "com.example.Foo.bar",
        state: "installed",
        waitsFor: "Java class 'com.example.Foo'",
        overloads: 2,
        events: 3,
        filtered: 0,
        decodeMs: 6,
        alsoHookedBy: [],
      },
      {
        config: "hooks.yaml",
        target: "libfoo.so!open",
        declaration: "libfoo.so!open",
        state: "waiting",
        waitsFor: "Module 'libfoo.so'",
        overloads: null,
        events: 0,
        filtered: 0,
        decodeMs: 0,
        alsoHookedBy: [],
      },
    ]);
  });

  it("lists each method or function an installed declaration hooks, with the events of its hooks", () => {
    const registry = new HookRegistry();
    const [receiveInt, receiveString, receiveBoolean, uninstalled] = [fakeHook(), fakeHook(), fakeHook(), fakeHook()];
    const [intRef, uintRef] = [fakeHook(), fakeHook()];
    const targets = new Map<Hook, string>([
      [receiveInt, "com.example.Foo.receive"],
      [receiveString, "com.example.Foo.receive"],
      [receiveBoolean, "com.example.Bar.receiveBoolean"],
      [intRef, "libfoo.so!receive_int_ref"],
      [uintRef, "libfoo.so!receive_uint_ref"],
    ]);
    registry.set(
      "hooks.yaml",
      entries(
        javaEntry("installed", {
          target: "com.example.*.receive*",
          hooks: [receiveInt, receiveString, receiveBoolean, uninstalled],
          hookedCount: 3,
        }),
        nativeEntry("installed", { target: "libfoo.so!receive_*", hooks: [intRef, uintRef], hookedCount: 2 }),
        javaEntry("waiting", { target: "com.example.*.send*" }),
      ),
    );
    countRecordedCall(receiveString, 1);
    countRecordedCall(receiveBoolean, 2);
    countRecordedCall(uintRef, 3);

    const kinds: HookKind[] = [];
    const statistics = registry.statistics((kind) => {
      kinds.push(kind);
      return { describeInstalledHook: (hook) => targets.get(hook), otherHooksOnSameFunction: () => [] };
    });

    expect(new Set(kinds)).toEqual(new Set(["java", "native"]));
    expect(
      statistics.map(({ target, declaration, state, overloads, events, decodeMs }) => ({ target, declaration, state, overloads, events, decodeMs })),
    ).toEqual([
      { target: "com.example.Foo.receive", declaration: "com.example.*.receive*", state: "installed", overloads: 2, events: 1, decodeMs: 1 },
      { target: "com.example.Bar.receiveBoolean", declaration: "com.example.*.receive*", state: "installed", overloads: 1, events: 1, decodeMs: 2 },
      { target: "libfoo.so!receive_int_ref", declaration: "libfoo.so!receive_*", state: "installed", overloads: null, events: 0, decodeMs: 0 },
      { target: "libfoo.so!receive_uint_ref", declaration: "libfoo.so!receive_*", state: "installed", overloads: null, events: 1, decodeMs: 3 },
      { target: "com.example.*.send*", declaration: "com.example.*.send*", state: "waiting", overloads: 0, events: 0, decodeMs: 0 },
    ]);
  });

  it("lists an installed declaration whose hooks all failed to install as one row", () => {
    const registry = new HookRegistry();
    registry.set("hooks.yaml", entries(javaEntry("installed", { target: "com.example.*.bar", hooks: [fakeHook()], hookedCount: 0 })));

    expect(registry.statistics(lookupOf(new Map())).map(({ target, overloads }) => [target, overloads])).toEqual([["com.example.*.bar", 0]]);
  });

  it("names the other declarations that hook the same function or overloads, also of another config", () => {
    const registry = new HookRegistry();
    // com.example.Foo.bar has 3 overloads: `com.example.*.b*` hooks 2 of them, `com.example.Foo.bar` all of them
    const [bar1, bar2, bar3, wildBar1, wildBar2] = [fakeHook(), fakeHook(), fakeHook(), fakeHook(), fakeHook()];
    const [memcpy, memmove, otherMemcpy] = [fakeHook(), fakeHook(), fakeHook()];
    const overloadOf = new Map<Hook, string>([
      [bar1, "bar(int)"],
      [bar2, "bar(String)"],
      [bar3, "bar()"],
      [wildBar1, "bar(int)"],
      [wildBar2, "bar(String)"],
      [memcpy, "memcpy"],
      [memmove, "memcpy"],
      [otherMemcpy, "memcpy"],
    ]);
    const targets = new Map<Hook, string>([
      [bar1, "com.example.Foo.bar"],
      [bar2, "com.example.Foo.bar"],
      [bar3, "com.example.Foo.bar"],
      [wildBar1, "com.example.Foo.bar"],
      [wildBar2, "com.example.Foo.bar"],
      [memcpy, "libc.so!memcpy"],
      // memmove is the same function as memcpy in some libcs
      [memmove, "libc.so!memmove"],
      [otherMemcpy, "libc.so!memcpy"],
    ]);
    registry.set(
      "/tmp/a.yaml",
      entries(
        javaEntry("installed", { target: "com.example.Foo.bar", hooks: [bar1, bar2, bar3], hookedCount: 3 }),
        javaEntry("installed", { target: "com.example.*.b*", hooks: [wildBar1, wildBar2], hookedCount: 2 }),
        nativeEntry("installed", { target: "libc.so!memcpy", hooks: [memcpy], hookedCount: 1 }),
        nativeEntry("installed", { target: "libc.so!memmove", hooks: [memmove], hookedCount: 1 }),
      ),
    );
    registry.set("/tmp/b.yaml", entries(nativeEntry("installed", { target: "libc.so!mem*", hooks: [otherMemcpy], hookedCount: 1 })));

    const statistics = registry.statistics(() => ({
      describeInstalledHook: (hook) => targets.get(hook),
      otherHooksOnSameFunction: (hook) => [...overloadOf.keys()].filter((other) => other !== hook && overloadOf.get(other) === overloadOf.get(hook)),
    }));

    expect(statistics.map(({ config, declaration, alsoHookedBy }) => [config, declaration, alsoHookedBy])).toEqual([
      ["a.yaml", "com.example.Foo.bar", [{ config: "a.yaml", declaration: "com.example.*.b*", target: "com.example.Foo.bar", overloads: 2 }]],
      ["a.yaml", "com.example.*.b*", [{ config: "a.yaml", declaration: "com.example.Foo.bar", target: "com.example.Foo.bar", overloads: 2 }]],
      [
        "a.yaml",
        "libc.so!memcpy",
        [
          { config: "a.yaml", declaration: "libc.so!memmove", target: "libc.so!memmove", overloads: null },
          { config: "b.yaml", declaration: "libc.so!mem*", target: "libc.so!memcpy", overloads: null },
        ],
      ],
      [
        "a.yaml",
        "libc.so!memmove",
        [
          { config: "a.yaml", declaration: "libc.so!memcpy", target: "libc.so!memcpy", overloads: null },
          { config: "b.yaml", declaration: "libc.so!mem*", target: "libc.so!memcpy", overloads: null },
        ],
      ],
      [
        "b.yaml",
        "libc.so!mem*",
        [
          { config: "a.yaml", declaration: "libc.so!memcpy", target: "libc.so!memcpy", overloads: null },
          { config: "a.yaml", declaration: "libc.so!memmove", target: "libc.so!memmove", overloads: null },
        ],
      ],
    ]);
  });
});
