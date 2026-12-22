import type { PlatformSpec } from "./entryPoint";
import { createRpcExports, createStandalone } from "./entryPoint";
import { ImmediateReadiness } from "./platform";
import type { PlatformStackTrace } from "./platformStackTrace";

const fakeStackTrace: PlatformStackTrace = { build: () => ({ javaStackTrace: [], nativeStackTrace: [] }) };

function makeSpec(overrides: Partial<PlatformSpec> = {}): PlatformSpec {
  return {
    platform: "ios",
    assertAvailable: () => {},
    hookKinds: () => [],
    stackTrace: fakeStackTrace,
    readiness: () => ImmediateReadiness,
    userScriptGlobals: () => [],
    ...overrides,
  };
}

describe("createRpcExports()", () => {
  it("checks assertAvailable() on loadUserScript and initFrookyAgent", async () => {
    const exports = createRpcExports(
      makeSpec({
        assertAvailable: () => {
          throw new Error("wrong platform");
        },
      }),
    );

    await expect(exports.loadUserScript("test.js", "")).rejects.toThrow("wrong platform");
    expect(() => exports.initFrookyAgent("none")).toThrow("wrong platform");
  });

  it("rejects calls before initFrookyAgent() and rejects double initialization", async () => {
    const exports = createRpcExports(makeSpec());
    try {
      expect(() => exports.loadFrookyConfigs([])).toThrow("frookyAgent is not initialized");
      expect(() => exports.hookStatistics()).toThrow("frookyAgent is not initialized");
      expect(exports.prepareDetach()).toBeUndefined();

      exports.initFrookyAgent("none");
      expect(() => exports.initFrookyAgent("none")).toThrow("frookyAgent is already initialized");
      await exports.loadFrookyConfigs([]);
      expect(exports.hookStatistics()).toEqual([]);
    } finally {
      await exports.prepareDetach();
    }
  });

  it("awaits async userScriptGlobals() and exposes globals and require() to user scripts", async () => {
    const recorded: unknown[] = [];
    const fakeBridge = { record: (value: unknown) => recorded.push(value) };
    const sources: string[] = [];
    const exports = createRpcExports(
      makeSpec({
        userScriptGlobals: async (source) => {
          sources.push(source);
          await Promise.resolve();
          return [{ module: "fake-bridge", global: "FakeBridge", value: fakeBridge }];
        },
      }),
    );

    await exports.loadUserScript("user.js", 'FakeBridge.record("global"); require("fake-bridge").record("require");');

    expect(sources).toHaveLength(1);
    expect(recorded).toEqual(["global", "require"]);
  });
});

describe("createStandalone()", () => {
  it("checks assertAvailable(), constructs the agent and loads embedded configs", async () => {
    expect(() =>
      createStandalone(
        makeSpec({
          assertAvailable: () => {
            throw new Error("unavailable");
          },
        }),
        [],
      ),
    ).toThrow("unavailable");

    const agent = createStandalone(makeSpec(), [{ hookCollections: [] }]);
    try {
      expect(agent.isTargetReady).toBe(true);
      expect(agent.hookStatistics()).toEqual([]);
    } finally {
      await agent.prepareDetach();
    }
  });
});
