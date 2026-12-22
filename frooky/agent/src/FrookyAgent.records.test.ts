import type { FrookyAgent } from "./FrookyAgent";
import { createAgent, fakeNormalizeCollection, fakePlatformHookManager, makeConfig, useLoggerSpies } from "./frookyAgentTestSupport";
import type { BaseEvent } from "./shared/event/baseEvent";
import type { InputFrookyConfig } from "./shared/frookyConfig";
import type { FrookyMetadata } from "./shared/frookyMetadata";
import type { HookManager } from "./shared/hook/hookManager";
import { ImmediateReadiness } from "./shared/platform";
import { canCompileCModule, LIBC, untilHooked, waitUntil } from "./shared/testSupport";

type OutputRecord = Record<string, any>;

// Real native hooks on atoi() of the C library, which the tests call with texts that no other thread of the app passes.
describe("FrookyAgent", () => {
  useLoggerSpies();

  const atoi = new NativeFunction(Process.getModuleByName(LIBC).getExportByName("atoi"), "int", ["pointer"]);
  const callAtoi = (text: string) => atoi(Memory.allocUtf8String(text));
  const atoiHook = (...param: unknown[]) => ({ symbol: "atoi", params: [param.length > 0 ? param : ["const char *", "text"]], returns: "int" });

  function hookFile(metadata: FrookyMetadata, ...hooks: unknown[]): InputFrookyConfig {
    return makeConfig({ metadata, hookCollections: [{ module: LIBC, hooks }] as InputFrookyConfig["hookCollections"] });
  }

  // A jailed iPhone records the calls of the app's own binaries, not the ones a test makes.
  const itRecordingOwnCalls = canCompileCModule ? it : it.skip;

  const loaded: { agent: FrookyAgent; ids: string[] }[] = [];

  // A detach in the tests unloads no script, so the hooks on atoi() are removed here.
  afterEach(async () => {
    for (const { agent, ids } of loaded.splice(0)) {
      for (const id of ids) await agent.loadFrookyConfig(makeConfig({ hookCollections: [] }), id);
    }
  });

  function setup() {
    const sent: BaseEvent[] = [];
    const manager = fakePlatformHookManager() as unknown as HookManager<any, any, any>;
    const { agent: frookyAgent } = createAgent(fakeNormalizeCollection(), manager, undefined, ImmediateReadiness, (events) => sent.push(...events));
    const ids: string[] = [];
    loaded.push({ agent: frookyAgent, ids });
    const agent = {
      loadFrookyConfig(config: InputFrookyConfig, id: string) {
        ids.push(id);
        return frookyAgent.loadFrookyConfig(config, id);
      },
      loadFrookyConfigs(configs: InputFrookyConfig[], configIds: string[]) {
        ids.push(...configIds);
        return frookyAgent.loadFrookyConfigs(configs, configIds);
      },
      hookSummary: () => frookyAgent.hookSummary(),
    };
    const records = (type: string): OutputRecord[] =>
      sent.map((event) => JSON.parse(JSON.stringify(event)) as OutputRecord).filter((record) => record.type === type);
    const callsWith = (text: string) => records("call").filter((call) => call.argsIn?.[0]?.value === text);
    // The `id`, the time and the address differ between runs.
    const hookRecords = () => records("hook").map(({ id: _id, timestamp: _timestamp, address: _address, ...fields }) => fields);
    const untilHooksRecord = () =>
      untilHooked(
        () => callAtoi("1"),
        () => callsWith("1").length > 0,
      );
    return { agent, callsWith, hookRecords, untilHooksRecord };
  }

  describe("the records of calls", () => {
    itRecordingOwnCalls(
      "has one record for a call that the hooks of several hook files record in the same way, with each of these hook files",
      async () => {
        const { agent, callsWith, untilHooksRecord } = setup();
        await agent.loadFrookyConfigs(
          [
            hookFile({ id: "rule-a" }, atoiHook()),
            hookFile({ name: "A file without an id" }, atoiHook()),
            hookFile({ id: "rule-c" }, atoiHook("const char *", "number")),
            hookFile({ id: "rule-d" }, atoiHook("const char *", "text", { argFilter: { startsWith: "never" } })),
          ],
          ["rules/a.yaml", "rules/b.yaml", "rules/c.yaml", "rules/d.yaml"],
        );
        await untilHooksRecord();

        expect(callAtoi("4242")).toBe(4242);
        await waitUntil(() => callsWith("4242").length >= 2, "the records of the call");

        const calls = callsWith("4242").map((call): OutputRecord => ({
          ...call,
          hookFiles: (call.hookFiles as string[]).toSorted((a, b) => a.localeCompare(b)),
        }));
        const [merged] = calls.filter((call) => call.argsIn[0].name === "text");
        expect(calls.map((call) => [call.argsIn[0].name, call.hookFiles]).sort(([a], [b]) => String(a).localeCompare(String(b)))).toEqual([
          ["number", ["rule-c"]],
          ["text", ["rule-a", "rules/b.yaml"]],
        ]);
        expect([merged.type, merged.kind, merged.module, merged.symbol, merged.returnValue.value]).toEqual(["call", "native", LIBC, "atoi", 4242]);

        const summary = new Map(agent.hookSummary().map((row) => [row.hookFile, row]));
        for (const file of ["rule-a", "rules/b.yaml", "rule-c"]) expect(summary.get(file)!.recorded).toBeGreaterThan(0);
        expect(summary.get("rule-d")!.recorded).toBe(0);
        expect(summary.get("rule-d")!.filtered).toBeGreaterThan(0);
      },
    );

    itRecordingOwnCalls("names the hook file of a single hook too", async () => {
      const { agent, callsWith, untilHooksRecord } = setup();
      await agent.loadFrookyConfig(hookFile({ id: "rule-a" }, atoiHook()), "rules/a.yaml");
      await untilHooksRecord();

      callAtoi("4243");
      await waitUntil(() => callsWith("4243").length > 0, "the record of the call");

      expect(callsWith("4243").map((call) => call.hookFiles)).toEqual([["rule-a"]]);
    });
  });

  describe("the records of hooks", () => {
    // The test agent is an Android one on every platform, and skips this function by the name of its module.
    const blocked = { module: "libc.so", hooks: ["pthread_getspecific"] };
    const withBlocked = (config: InputFrookyConfig): InputFrookyConfig => ({
      ...config,
      hookCollections: [...config.hookCollections, blocked] as InputFrookyConfig["hookCollections"],
    });
    const skipped = {
      module: "libc.so",
      symbol: "pthread_getspecific",
      reason: "Frida's Interceptor uses it itself, so installing the hook hangs the app",
    };
    const missing = { symbol: "frooky_no_such_function" };
    const named = (symbol: string, state: string, file = "rule-a") => ({ type: "hook", state, hookFile: file, kind: "native", module: LIBC, symbol });
    const bySymbol = (records: OutputRecord[]) => [...records].sort((a, b) => `${a.symbol} ${a.state}`.localeCompare(`${b.symbol} ${b.state}`));

    it("has one record for each hook that is hooked, not found or skipped, and one when it is removed", async () => {
      const { agent, hookRecords } = setup();

      await agent.loadFrookyConfig(withBlocked(hookFile({ id: "rule-a" }, atoiHook(), missing)), "rules/a.yaml");
      await waitUntil(() => hookRecords().length >= 3, "the records of the hooks");

      expect(bySymbol(hookRecords())).toEqual([
        named("atoi", "hooked"),
        named("frooky_no_such_function", "notFound"),
        { ...named("pthread_getspecific", "skipped"), ...skipped },
      ]);

      await agent.loadFrookyConfig(withBlocked(hookFile({ id: "rule-a" }, missing)), "rules/a.yaml");
      await waitUntil(() => hookRecords().length >= 4, "the record of the removed hook");

      expect(hookRecords().slice(3)).toEqual([named("atoi", "removed")]);
    });

    it("has a record for a hook that waits for its module, with what it waits for", async () => {
      const { agent, hookRecords } = setup();
      const config = makeConfig({
        hookCollections: [{ module: "libfrooky_never_loaded.so", hooks: [{ symbol: "run" }] }] as InputFrookyConfig["hookCollections"],
      });

      await agent.loadFrookyConfig(config, "rules/later.yaml");
      await waitUntil(() => hookRecords().length >= 1, "the record of the hook");

      const [{ waitsFor, ...record }] = hookRecords();
      expect(record).toEqual({
        type: "hook",
        state: "waiting",
        hookFile: "rules/later.yaml",
        kind: "native",
        module: "libfrooky_never_loaded.so",
        symbol: "run",
      });
      expect(String(waitsFor)).toContain("libfrooky_never_loaded.so");
    });

    itRecordingOwnCalls("moves the hooks to the new id when the id of their hook file changes", async () => {
      const { agent, hookRecords, callsWith, untilHooksRecord } = setup();
      await agent.loadFrookyConfig(hookFile({ id: "rule-a" }, atoiHook(), missing), "rules/a.yaml");
      await waitUntil(() => hookRecords().length >= 2, "the records of the hooks");
      await untilHooksRecord();

      await agent.loadFrookyConfig(hookFile({ id: "rule-renamed" }, atoiHook(), missing), "rules/a.yaml");
      await waitUntil(() => hookRecords().length >= 6, "the records of the renamed hooks");

      expect(bySymbol(hookRecords().slice(2))).toEqual([
        named("atoi", "hooked", "rule-renamed"),
        named("atoi", "removed"),
        named("frooky_no_such_function", "notFound", "rule-renamed"),
        named("frooky_no_such_function", "removed"),
      ]);

      callAtoi("4244");
      await waitUntil(() => callsWith("4244").length > 0, "the record of a call after the change");
      expect(callsWith("4244").map((call) => call.hookFiles)).toEqual([["rule-renamed"]]);
    });

    itRecordingOwnCalls("summarizes every hook with its state and its calls", async () => {
      const { agent, callsWith, untilHooksRecord } = setup();
      await agent.loadFrookyConfig(withBlocked(hookFile({ id: "rule-a" }, atoiHook(), missing)), "rules/a.yaml");
      await untilHooksRecord();
      const recorded = callsWith("1").length;

      const rows = agent.hookSummary().map(({ target: { address: _address, ...target }, ...row }) => ({ ...row, target }));

      expect(bySymbol(rows.map((row) => ({ ...row, symbol: row.target.symbol })))).toEqual([
        {
          hookFile: "rule-a",
          kind: "native",
          target: { module: LIBC, symbol: "atoi" },
          state: "hooked",
          recorded: rows[0].recorded,
          filtered: 0,
          symbol: "atoi",
        },
        {
          hookFile: "rule-a",
          kind: "native",
          target: { module: LIBC, symbol: "frooky_no_such_function" },
          state: "notFound",
          recorded: 0,
          filtered: 0,
          symbol: "frooky_no_such_function",
        },
        {
          hookFile: "rule-a",
          kind: "native",
          target: { module: skipped.module, symbol: skipped.symbol },
          state: "skipped",
          recorded: 0,
          filtered: 0,
          reason: skipped.reason,
          symbol: skipped.symbol,
        },
      ]);
      expect(rows.find((row) => row.state === "hooked")!.recorded).toBeGreaterThanOrEqual(recorded);
    });
  });
});
