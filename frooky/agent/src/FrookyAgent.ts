import { hookedAddresses } from "./gum/hookedAddresses";
import type { SelfTerminationReport } from "./gum/selfTermination";
import { watchSelfTermination } from "./gum/selfTermination";
import { setReadiness, watchLinker } from "./gum/unsafeContext";
import type { CrashHookLookup, CrashReport } from "./shared/crashReporter";
import { combineCrashHookLookups, installCrashReporter } from "./shared/crashReporter";
import { DEFAULT_FROOKY_SETTINGS, DEFAULT_SETTING_LOG_LEVEL, PROGRESS_INTERVAL_MS } from "./shared/defaultValues";
import type { BaseEvent } from "./shared/event/baseEvent";
import { EventSender } from "./shared/event/eventSender";
import type { HookEvent } from "./shared/event/hookEvent";
import type { InputFrookyConfig } from "./shared/frookyConfig";
import { mergeSettings } from "./shared/inputParsing/inputSettings";
import type { HookToResolve, LoadedHookEntry } from "./shared/hook/configDiff";
import { diffConfig } from "./shared/hook/configDiff";
import type { Hook, HookKind } from "./shared/hook/hook";
import { countRecordedCall } from "./shared/hook/hook";
import type { CheckedHook, HookProgress, HookStatistic, LoadSummary } from "./shared/hook/hookDescriptions";
import { describeConfig, describeLoad } from "./shared/hook/hookDescriptions";
import type { HookKindDefinition } from "./shared/hook/hookKind";
import { COLLECTION_KINDS, normalizeKindHooks } from "./shared/hook/hookKind";
import type { HookManager, LaterHooks, Resolution } from "./shared/hook/hookManager";
import { isWaiting } from "./shared/hook/hookManager";
import { HookRegistry } from "./shared/hook/hookRegistry";
import { setTimeoutOnJsThread } from "./shared/jsThread";
import type { LogLevel } from "./shared/logger";
import { logger } from "./shared/logger";
import { setFridaTypesInLogs } from "./shared/logTypeName";
import type { Readiness, TargetPlatform } from "./shared/platform";
import { ImmediateReadiness, platformDisplayName } from "./shared/platform";
import type { PlatformStackTrace } from "./shared/platformStackTrace";
import { errorMessage, plural } from "./shared/utils";

type LoadedHookKind = HookKindDefinition & { manager: HookManager<any, any, any> };
type InstalledHook = { hook: Hook; manager: HookManager<any, any, any> };

const RECORDABLE_CHECK_DELAY_MS = 100;
const MAX_UNRECORDABLE_EXAMPLES = 5;

export type FrookyAgentOptions = {
  platform: TargetPlatform;
  hookKinds: HookKindDefinition[];
  stackTrace: PlatformStackTrace;
  readiness?: Readiness;
  unrecordableHooks?: (hooks: Hook[]) => Hook[];
  logLevel?: LogLevel;
  reportProgress?: (progress: HookProgress) => void;
  sendEvents?: (events: BaseEvent[]) => void;
  keepEmptyFields?: boolean;
  fridaTypes?: boolean;
};

export class FrookyAgent {
  private readonly eventSender: EventSender;
  private readonly platform: TargetPlatform;
  private readonly hookKinds: LoadedHookKind[];
  private readonly kindsByName: Map<HookKind, LoadedHookKind>;
  private readonly registry = new HookRegistry();
  private readonly reportProgress?: (progress: HookProgress) => void;
  private readonly unrecordableHooks?: (hooks: Hook[]) => Hook[];
  // By hook file, until checkRecordable() looks at them.
  private readonly newlyInstalled = new Map<string, InstalledHook[]>();
  // Resolves once the target's own code is loaded and about to run (immediately on iOS and when attaching).
  // Target class lookups, non-early native hooks, and Java frames in native stack traces wait for it.
  public readonly targetReady: Promise<void>;
  public isTargetReady = false;
  private readonly targetReadyMarked: Promise<void>;
  private readonly targetReadyLookups: Promise<void>[] = [];
  private readonly lookupCancellations = new WeakMap<LoadedHookEntry, (() => void)[]>();
  private progressReportScheduled = false;
  private progressStopped = false;
  private readonly stackTrace: PlatformStackTrace;
  private selfTerminationWatch?: { detach(): void };

  constructor(options: FrookyAgentOptions) {
    const {
      platform,
      hookKinds,
      stackTrace,
      readiness = ImmediateReadiness,
      unrecordableHooks,
      logLevel = DEFAULT_SETTING_LOG_LEVEL,
      reportProgress,
      sendEvents,
      keepEmptyFields = false,
      fridaTypes = false,
    } = options;
    if (Process.pointerSize !== 8) {
      throw new Error(
        `[!] frooky supports only 64-bit processes (arm64, x86_64), but this process is ${Process.arch} (${Process.pointerSize * 8}-bit). An app that ships only 32-bit native libraries runs as a 32-bit process.`,
      );
    }
    this.eventSender = new EventSender({ ...(sendEvents ? { sendFn: sendEvents } : {}), keepEmptyFields, fridaTypes });
    logger.setVerbosity(logLevel);
    setFridaTypesInLogs(fridaTypes);
    logger.info(`Agent init: ${platformDisplayName(platform)} (${Process.platform}/${Process.arch}), pid ${Process.id}, Frida ${Frida.version}`);
    if (logger.isEnabled("debug")) logger.debug(`Target process:\n${JSON.stringify(Process, null, 2)}`);

    this.eventSender.start();

    this.stackTrace = stackTrace;
    this.platform = platform;
    this.reportProgress = reportProgress;
    this.unrecordableHooks = unrecordableHooks;
    this.targetReady = readiness.promise;
    if (readiness.isReady) {
      this.prepareStackTrace(stackTrace);
      this.isTargetReady = true;
      setReadiness(ImmediateReadiness);
      this.targetReadyMarked = Promise.resolve();
    } else {
      const agent = this;
      setReadiness({
        promise: readiness.promise,
        get isReady() {
          return agent.isTargetReady;
        },
      });
      this.targetReadyMarked = readiness.promise.then(() => {
        this.prepareStackTrace(stackTrace);
        this.isTargetReady = true;
        logger.info("targetReady: the app's code is loaded and about to run, installing the hooks that waited for it");
      });
    }
    watchLinker();
    this.hookKinds = hookKinds.map((hookKind) => ({ ...hookKind, manager: hookKind.createManager(this) }));
    this.kindsByName = new Map(this.hookKinds.map((hookKind) => [hookKind.kind, hookKind]));
    readiness.holdBack?.(this);
  }

  private prepareStackTrace(stackTrace: PlatformStackTrace): void {
    try {
      stackTrace.prepare?.();
    } catch (e) {
      logger.warn(`Failed to prepare the stack traces at targetReady, native hooks' stack traces may lack Java frames: ${e}`);
    }
  }

  public hookManager<T extends HookManager<any, any, any> = HookManager<any, any, any>>(kind: HookKind): T | undefined {
    return this.kindsByName.get(kind)?.manager as T | undefined;
  }

  private kindOf(kind: HookKind): LoadedHookKind {
    return this.kindsByName.get(kind)!;
  }

  public whenTargetReadyHandled(): Promise<void> {
    return this.targetReadyMarked.then(() => Promise.all(this.targetReadyLookups)).then(() => undefined);
  }

  public reportCrashes(report: (crash: CrashReport) => void): void {
    const lookups = this.hookKinds
      .map(({ manager }) => manager.crashHookLookup())
      .filter((lookup): lookup is CrashHookLookup => lookup !== undefined);
    installCrashReporter(combineCrashHookLookups(lookups), report);
  }

  public reportSelfTermination(report: (termination: SelfTerminationReport, received: () => void) => void): void {
    this.selfTerminationWatch = watchSelfTermination({
      stackTrace: this.stackTrace,
      deliver: (termination, received) => {
        // What is still queued is lost with the process.
        logger.flush();
        this.eventSender.flushNow();
        report(termination, received);
      },
    });
  }

  // Resolves once initial lookups settle (spawn mode resumes the app then); targetReady and late hooks keep resolving.
  public loadFrookyConfigs(inputFrookyConfigs: InputFrookyConfig[], configIds?: string[]): Promise<void> {
    const initializing: Promise<void>[] = [];
    const loaded = Promise.all(
      inputFrookyConfigs.map((inputFrookyConfig, i) =>
        this.applyFrookyConfig(inputFrookyConfig, configIds?.[i], false, initializing)
          .then((summary) => {
            logger.info(`Loaded ${describeConfig(inputFrookyConfig, configIds?.[i])}: ${describeLoad(summary)}`);
          })
          .catch((e) => {
            logger.error(`Error during loading of the frooky config: ${String(e)}`);
          }),
      ),
    );
    // Report even if no config was valid so the host stops waiting.
    void loaded.then(() => this.scheduleProgressReport());
    return Promise.all(initializing).then(() => undefined);
  }

  // The diff runs before the first await so consecutive reloads apply in order.
  public async loadFrookyConfig(inputFrookyConfig: InputFrookyConfig, configId?: string, retryNotFound = false) {
    const isReload = configId !== undefined && this.registry.has(configId);
    const summary = await this.applyFrookyConfig(inputFrookyConfig, configId, retryNotFound);
    this.scheduleProgressReport();
    const verb = !isReload ? "Loaded" : retryNotFound ? "Reloaded" : "Updated";
    logger.info(`${verb} ${describeConfig(inputFrookyConfig, configId)}: ${describeLoad(summary)}`);
  }

  private async applyFrookyConfig(
    inputFrookyConfig: InputFrookyConfig,
    configId?: string,
    retryNotFound = false,
    initializing?: Promise<void>[],
  ): Promise<LoadSummary> {
    const label = describeConfig(inputFrookyConfig, configId);
    logger.debug(`Parsing ${label}`);

    const displayName = platformDisplayName(this.platform);
    const declaredPlatform = inputFrookyConfig.metadata?.platform;
    if (declaredPlatform !== undefined && declaredPlatform.toLowerCase() !== this.platform) {
      logger.warn(
        `The platform declared in the frooky configuration does not match the actual platform (${displayName}). Not all hooks may be valid.`,
      );
    }

    const frookySettings = mergeSettings(DEFAULT_FROOKY_SETTINGS, inputFrookyConfig.settings);

    const unsupportedNames = new Set<string>();
    for (const collection of inputFrookyConfig.hookCollections) {
      if (this.hookKinds.some((hookKind) => hookKind.isCollection(collection))) continue;
      const known = COLLECTION_KINDS.find((candidate) => candidate.isCollection(collection));
      if (known) unsupportedNames.add(known.name);
    }
    for (const name of unsupportedNames) {
      logger.warn(`Skipping the ${name} hook collections of ${label}: ${displayName} has no ${name} hooks`);
    }

    const declarationsByKind = new Map<LoadedHookKind, unknown[]>();
    for (const hookKind of this.hookKinds) {
      logger.debug(`Normalizing '${hookKind.kind}' hooks`);
      declarationsByKind.set(hookKind, normalizeKindHooks(hookKind, inputFrookyConfig, frookySettings, label));
    }

    const id = this.registry.idOf(configId);
    const { entries, toResolve, removedEntries, ...counts } = diffConfig(this.registry.get(id), declarationsByKind, retryNotFound);
    const allToResolve = [...toResolve.values()].flat();
    for (const { entry } of allToResolve) {
      this.cancelLookups(entry);
      entry.state = "resolving";
    }
    for (const entry of removedEntries) {
      if (entry.state === "installed" && entry.hooks) this.kindOf(entry.kind).manager.unregisterHooks(entry.hooks);
      entry.state = "removed";
      this.cancelLookups(entry);
    }
    this.registry.set(id, entries);

    const parsed = this.hookKinds
      .map((hookKind) => ({ count: declarationsByKind.get(hookKind)?.length ?? 0, kindLabel: `${hookKind.name} hook` }))
      .filter(({ count }) => count > 0)
      .map(({ count, kindLabel }) => plural(count, kindLabel));
    logger.info(`Parsed ${label}: ${parsed.length > 0 ? parsed.join(" and ") : "0 hooks"}, ${allToResolve.length} to resolve`);
    this.scheduleProgressReport();

    const hookedCounts = await Promise.all(
      this.hookKinds.map(({ kind, manager }) => this.resolveAndRegisterHooks(manager, toResolve.get(kind) ?? [], kind, label, initializing)),
    );
    const hookedOf = (methods: boolean) =>
      this.hookKinds.reduce((count, { hooksMethods }, i) => (hooksMethods === methods ? count + hookedCounts[i] : count), 0);

    return {
      ...counts,
      hookedMethods: hookedOf(true),
      hookedFunctions: hookedOf(false),
      waiting: allToResolve.filter(({ entry }) => entry.state === "waiting").length,
      notFound: allToResolve.filter(({ entry }) => entry.state === "notFound").length,
    };
  }

  // Pushes to initializing and targetReadyLookups before the first await so callers can await them.
  private async resolveAndRegisterHooks(
    manager: HookManager<any, any, any>,
    hooksToResolve: HookToResolve[],
    kind: string,
    source: string,
    initializing?: Promise<void>[],
  ): Promise<number> {
    if (hooksToResolve.length === 0) return 0;
    let markInitialized: () => void = () => {};
    initializing?.push(new Promise<void>((resolve) => (markInitialized = resolve)));
    let markLookedUp: () => void = () => {};
    if (!this.isTargetReady) this.targetReadyLookups.push(new Promise<void>((resolve) => (markLookedUp = resolve)));

    let countSuccessfulHooks = 0;
    const recordInstalled = ({ entry }: HookToResolve, hooks: Hook[], hookedCount = hooks.length) => {
      if (entry.state === "removed") {
        manager.unregisterHooks(hooks);
        return;
      }
      this.scheduleProgressReport();
      this.scheduleRecordableCheck(source, manager, hooks);
      countSuccessfulHooks += hookedCount;
      entry.hooks = entry.hooks ? [...entry.hooks, ...hooks] : hooks;
      entry.hookedCount = (entry.hookedCount ?? 0) + hookedCount;
      entry.state = "installed";
    };
    const install = (hookToResolve: HookToResolve, hooks: Hook[] | null) => {
      if (hookToResolve.entry.state === "removed") {
        // Unregister hooks that resolved and installed while the declaration was being removed.
        if (hooks) manager.unregisterHooks(hooks);
        return;
      }
      if (!hooks) {
        hookToResolve.entry.state = "notFound";
        this.scheduleProgressReport();
        return;
      }
      recordInstalled(hookToResolve, hooks, manager.registerHooks(hooks, source));
    };
    const reject = ({ entry }: HookToResolve, reason: unknown) => {
      if (entry.state !== "resolving" && entry.state !== "waiting") return;
      entry.state = "notFound";
      logger.warn(`Failed to hook ${entry.target} (${source}): ${errorMessage(reason)}`);
      this.scheduleProgressReport();
    };

    let resolutions: Resolution<Hook[] | null>[];
    const laterHooks: LaterHooks<Hook[]> = {
      wanted: (i) => hooksToResolve[i].entry.state !== "removed",
      installed: (i, hooks, hookedCount) => recordInstalled(hooksToResolve[i], hooks, hookedCount),
      onRemoved: (i, cancel) => {
        const { entry } = hooksToResolve[i];
        if (entry.state === "removed") cancel();
        else this.lookupCancellations.set(entry, [...(this.lookupCancellations.get(entry) ?? []), cancel]);
      },
    };
    try {
      resolutions = await manager.resolveHooks(
        hooksToResolve.map((hookToResolve) => hookToResolve.declaration),
        source,
        laterHooks,
      );
    } catch (e) {
      for (const { entry } of hooksToResolve) {
        if (entry.state === "resolving") entry.state = "notFound";
      }
      this.scheduleProgressReport();
      logger.error(`Error while resolving ${kind} hooks of ${source}: ${String(e)}`);
      markInitialized();
      markLookedUp();
      return 0;
    }

    const lookedUp = resolutions.map((resolution, i): HookToResolve | undefined | Promise<HookToResolve | undefined> => {
      const hookToResolve = hooksToResolve[i];
      if (!(resolution instanceof Promise)) {
        install(hookToResolve, resolution);
        return undefined;
      }
      return resolution.then(
        (result) => {
          if (!isWaiting(result)) {
            install(hookToResolve, result);
            return undefined;
          }
          void result.waiting.then(
            (hooks) => install(hookToResolve, hooks),
            (reason) => reject(hookToResolve, reason),
          );
          return hookToResolve;
        },
        (reason) => {
          reject(hookToResolve, reason);
          return undefined;
        },
      );
    });
    markInitialized();
    // Only some of them are promises.
    // oxlint-disable-next-line typescript/await-thenable
    const allLookedUp = await Promise.all(lookedUp);
    markLookedUp();
    this.reportWaiting(allLookedUp.filter((hookToResolve) => hookToResolve !== undefined));
    return countSuccessfulHooks;
  }

  private cancelLookups(entry: LoadedHookEntry): void {
    const cancellations = this.lookupCancellations.get(entry);
    if (!cancellations) return;
    this.lookupCancellations.delete(entry);
    for (const cancel of cancellations) {
      try {
        cancel();
      } catch (e) {
        logger.warn(`Failed to stop a lookup: ${String(e)}`);
      }
    }
  }

  private reportWaiting(hooksToResolve: HookToResolve[]): void {
    const waiting = hooksToResolve.filter(({ entry }) => entry.state === "resolving");
    if (waiting.length === 0) return;
    const lookups = new Set<string>();
    for (const { entry } of waiting) {
      entry.state = "waiting";
      lookups.add(entry.waitsFor);
    }
    for (const lookup of lookups) {
      logger.info(`${lookup} isn't loaded yet. Its hooks are installed when it loads.`);
    }
    this.scheduleProgressReport();
  }

  // Collects the hooks for a moment, so that a file gets one warning.
  private scheduleRecordableCheck(source: string, manager: HookManager<any, any, any>, hooks: Hook[]): void {
    if (!this.unrecordableHooks) return;
    if (this.newlyInstalled.size === 0) setTimeoutOnJsThread(() => this.checkRecordable(), RECORDABLE_CHECK_DELAY_MS);
    const installed = hooks.map((hook) => ({ hook, manager }));
    this.newlyInstalled.set(source, [...(this.newlyInstalled.get(source) ?? []), ...installed]);
  }

  private checkRecordable(): void {
    const bySource = [...this.newlyInstalled];
    this.newlyInstalled.clear();
    for (const [source, installed] of bySource) {
      const unrecordable = new Set(this.unrecordableHooks!(installed.map(({ hook }) => hook)));
      const targets = new Set<string>();
      const recordableTargets = new Set<string>();
      for (const { hook, manager } of installed) {
        const target = manager.describeInstalledHook(hook);
        if (target !== undefined) (unrecordable.has(hook) ? targets : recordableTargets).add(target);
      }
      // Overloads have the same target, and the app may call only one of them.
      for (const target of recordableTargets) targets.delete(target);
      if (targets.size === 0) continue;
      const examples = [...targets].slice(0, MAX_UNRECORDABLE_EXAMPLES).join(", ") + (targets.size > MAX_UNRECORDABLE_EXAMPLES ? ", ..." : "");
      logger.warn(
        `${plural(targets.size, "hooked function")} of ${source} can't record anything (${examples}). No binary of the app that was prepared with gum-graft calls ${targets.size === 1 ? "it" : "them"} directly, and without a jailbreak frooky can't see other calls. Hook the API that the app uses instead.`,
      );
    }
  }

  public hookProgress(): HookProgress {
    return this.registry.progress();
  }

  private scheduleProgressReport(): void {
    const reportProgress = this.reportProgress;
    if (!reportProgress || this.progressReportScheduled || this.progressStopped) return;
    this.progressReportScheduled = true;
    // May be called from app threads (e.g. at targetReady).
    setTimeoutOnJsThread(() => {
      if (!this.progressReportScheduled || this.progressStopped) return;
      this.progressReportScheduled = false;
      reportProgress(this.hookProgress());
    }, PROGRESS_INTERVAL_MS);
  }

  public addEventToLog(event: HookEvent, hook?: Hook, decodeMs: number = 0): void {
    this.eventSender.push(event);
    if (hook) countRecordedCall(hook, decodeMs);
  }

  public async prepareDetach(): Promise<void> {
    this.selfTerminationWatch?.detach();
    await Promise.all(this.hookKinds.map(({ manager }) => manager.prepareDetach()));
    setReadiness(ImmediateReadiness);
    logger.flush();
    if (this.progressReportScheduled && this.reportProgress) {
      this.progressReportScheduled = false;
      this.reportProgress(this.hookProgress());
    }
    this.progressStopped = true;
    this.eventSender.stop();
    this.eventSender.flushNow();
  }

  public hookStatistics(): HookStatistic[] {
    return this.registry.statistics((kind) => {
      const manager = this.kindOf(kind).manager;
      return {
        describeInstalledHook: (hook) => manager.describeInstalledHook(hook),
        otherHooksOnSameFunction: (hook) => [...manager.otherHooksOnSameFunction(hook), ...(hookedAddresses.hooksOfOtherKindsAt(hook) as Hook[])],
      };
    });
  }

  // Resolves declarations across configs in one pass per kind without installing hooks.
  public async checkFrookyConfigs(inputFrookyConfigs: InputFrookyConfig[], configIds?: string[]): Promise<CheckedHook[]> {
    const results: CheckedHook[] = [];
    for (const hookKind of this.hookKinds) {
      const items: { config: string; target: string; declaration: unknown }[] = [];
      inputFrookyConfigs.forEach((inputFrookyConfig, i) => {
        const config = configIds?.[i] ?? describeConfig(inputFrookyConfig);
        const frookySettings = mergeSettings(DEFAULT_FROOKY_SETTINGS, inputFrookyConfig.settings);
        for (const declaration of normalizeKindHooks(hookKind, inputFrookyConfig, frookySettings, config)) {
          items.push({ config, target: hookKind.describeTarget(declaration), declaration });
        }
      });
      if (items.length === 0) continue;
      const resolutions = await hookKind.manager.resolveHooks(items.map((item) => item.declaration));
      for (let i = 0; i < items.length; i++) {
        const { config, target } = items[i];
        try {
          const result = await resolutions[i];
          if (isWaiting(result)) {
            result.waiting.catch(() => {});
            results.push({ config, target, state: "waiting" });
          } else {
            results.push({ config, target, state: result && result.length > 0 ? "resolved" : "notFound" });
          }
        } catch {
          results.push({ config, target, state: "notFound" });
        }
      }
    }
    return results;
  }
}
