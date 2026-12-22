import ObjC from "frida-objc-bridge";
import type { LaterHooks, Resolution, Waiting } from "../shared/hook/hookManager";
import { isWaiting } from "../shared/hook/hookManager";
import { waitUntil } from "../shared/testSupport";
import { sleepMilliseconds } from "../shared/utils";
import { loadAnotherModule, unloadedFramework, within } from "./testModules";
import type { TypeLookup } from "./typeLookup";
import { lookUpTypes } from "./typeLookup";

// until `done`, see waitUntil()
function until(done: () => boolean): Promise<void> {
  return waitUntil(done, "the module load to be handled");
}

// what a Resolution that waits for its type waits on
async function waitingOf<T>(resolution: Resolution<T>): Promise<Waiting<T>> {
  const result = await resolution;
  if (!isWaiting(result)) throw new Error("expected the declaration to wait for its type");
  return result;
}

// A lookup of the types in `types`, by name, whose hooks are `<declaration index>:<type>`; null for a declaration
// that matches none
function lookupOf(
  types: Map<string, string>,
  overrides: Partial<TypeLookup<string, string>> = {},
): TypeLookup<string, string> & { finds: number; installed: string[][] } {
  const lookup = {
    indices: [0, 1],
    isPattern: false,
    finds: 0,
    installed: [] as string[][],
    find: () => {
      lookup.finds++;
      return new Map(types);
    },
    hooksFor: (index: number, found: string[]) => (index === 1 && found.includes("Unhookable") ? null : found.map((type) => `${index}:${type}`)),
    install: (hooks: string[]) => {
      lookup.installed.push(hooks);
      return hooks.length;
    },
    ...overrides,
  };
  return lookup;
}

// LaterHooks that collects what it is given, and `remove()`, which removes every declaration
function collectingLaterHooks(): LaterHooks<string[]> & { added: [number, string[]][]; remove: () => void } {
  const cancellations: (() => void)[] = [];
  let removed = false;
  const later = {
    added: [] as [number, string[]][],
    wanted: () => !removed,
    installed: (index: number, hooks: string[]) => later.added.push([index, hooks]),
    onRemoved: (_index: number, cancel: () => void) => {
      if (removed) cancel();
      else cancellations.push(cancel);
    },
    remove: () => {
      removed = true;
      for (const cancel of cancellations.splice(0)) cancel();
    },
  };
  return later;
}

describe("lookUpTypes()", () => {
  it("resolves the declarations on a loaded type right away", () => {
    const resolutions = lookUpTypes(lookupOf(new Map([["NSURL", "NSURL"]])));

    expect(resolutions).toEqual([["0:NSURL"], ["1:NSURL"]]);
  });

  it("waits for a type until a module load brings it, after the Objective-C runtime registered its classes", async () => {
    const framework = unloadedFramework();
    const lookup = lookupOf(new Map(), {
      find: () => (framework.objcClass in ObjC.classes ? new Map([[framework.objcClass, framework.objcClass]]) : new Map()),
    });

    const [first, second] = await Promise.all(lookUpTypes(lookup).map(waitingOf));
    framework.load();

    expect(await within(first.waiting, 5000, `Waiting for ${framework.objcClass}`)).toEqual([`0:${framework.objcClass}`]);
    expect(await within(second.waiting, 5000, `Waiting for ${framework.objcClass}`)).toEqual([`1:${framework.objcClass}`]);
  });

  it("hooks the types a pattern matches in modules that load later, and passes them to LaterHooks", async () => {
    const types = new Map([["MyApp.FirstViewModel", "FirstViewModel"]]);
    const lookup = lookupOf(types, { isPattern: true });
    const later = collectingLaterHooks();

    const resolutions = lookUpTypes({ ...lookup, laterHooks: later });
    types.set("MyApp.SecondViewModel", "SecondViewModel");
    loadAnotherModule();
    await until(() => later.added.length === 2);

    expect(resolutions).toEqual([["0:FirstViewModel"], ["1:FirstViewModel"]]);
    expect(later.added).toEqual([
      [0, ["0:SecondViewModel"]],
      [1, ["1:SecondViewModel"]],
    ]);
    expect(lookup.installed).toEqual([["0:SecondViewModel"], ["1:SecondViewModel"]]);
    later.remove();
  });

  it("runs afterModuleLoad after the lookups of a module load that found types, not after one that found none", async () => {
    const types = new Map([["MyApp.FirstViewModel", "FirstViewModel"]]);
    const later = collectingLaterHooks();
    let afterLoads = 0;
    const lookup = lookupOf(types, { isPattern: true, afterModuleLoad: () => afterLoads++ });

    void lookUpTypes({ ...lookup, laterHooks: later });
    loadAnotherModule();
    await until(() => lookup.finds === 2);
    const afterLoadWithoutTypes = afterLoads;
    types.set("MyApp.SecondViewModel", "SecondViewModel");
    loadAnotherModule();
    await until(() => later.added.length === 2);

    expect([afterLoadWithoutTypes, afterLoads]).toEqual([0, 1]);
    later.remove();
  });

  it("stops looking once every declaration of a pattern is removed", async () => {
    const types = new Map<string, string>();
    const lookup = lookupOf(types, { isPattern: true });
    const later = collectingLaterHooks();

    const resolutions = lookUpTypes({ ...lookup, laterHooks: later });
    const { waiting } = await waitingOf(resolutions[0]);
    later.remove();
    const findsBeforeLoad = lookup.finds;
    types.set("MyApp.LateViewModel", "LateViewModel");
    loadAnotherModule();
    // the time the lookup after the load would come
    await sleepMilliseconds(300);

    expect(lookup.finds).toBe(findsBeforeLoad);
    expect(await Promise.race([waiting.then(() => "settled"), sleepMilliseconds(100).then(() => "pending")])).toBe("pending");
  });

  it("stops looking right away when every declaration was already removed before subscribing", async () => {
    const types = new Map<string, string>();
    const lookup = lookupOf(types);
    const later = collectingLaterHooks();
    later.remove();

    void lookUpTypes({ ...lookup, laterHooks: later });
    const findsBeforeLoad = lookup.finds;
    types.set("MyApp.NeverSeen", "NeverSeen");
    loadAnotherModule();
    await sleepMilliseconds(300);

    expect(lookup.finds).toBe(findsBeforeLoad);
  });
});
