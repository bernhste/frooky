import { NativeHookManager } from "./native/hook/nativeHookManager";
import { NativeHookNormalizer } from "./native/hook/nativeHookNormalizer";
import { markTargetReady, watchLinker } from "./native/unsafeContext";
import { combineCrashHookLookups, CrashHookLookup, CrashReport, installCrashReporter } from "./shared/crashReporter";
import {
  DEFAULT_BASE_DECODER_SETTINGS,
  DEFAULT_HOOK_SETTINGS,
  DEFAULT_SETTING_LOG_LEVEL,
  DEFAULT_SETTING_LOG_TO,
  PROGRESS_INTERVAL_MS,
} from "./shared/defaultValues";
import { BaseEvent } from "./shared/event/baseEvent";
import { EventSender } from "./shared/event/eventSender";
import { HookEvent } from "./shared/event/hookEvent";
import { LogEvent } from "./shared/event/logEvent";
import { InputFrookyConfig } from "./shared/frookyConfig";
import { setTimeoutOnJsThread } from "./shared/jsThread";
import { Platform } from "./shared/frookyMetadata";
import { FrookySettings } from "./shared/frookySettings";
import { diffConfig, HookToResolve, LoadedHookEntry } from "./shared/hook/configDiff";
import { collectionHookKind, Hook, HookKind, hooksMethods } from "./shared/hook/hook";
import {
  describeConfig,
  describeInputHook,
  describeLoad,
  describeLookup,
  HookProgress,
  HookStatistic,
  LoadSummary,
} from "./shared/hook/hookDescriptions";
import { HookManager, isWaiting, LaterHooks, Resolution } from "./shared/hook/hookManager";
import { HookNormalizer } from "./shared/hook/hookNormalizer";
import { HookRegistry } from "./shared/hook/hookRegistry";
import { logger, LogLevel, LogTo } from "./shared/logger";
import { PlatformStackTrace } from "./shared/platformStackTrace";
import { plural } from "./shared/utils";

// The hooks of one kind that a platform supports besides native hooks, e.g. Java hooks on Android
export type PlatformHookKind = {
  kind: Exclude<HookKind, "native">;
  // e.g. `Java hook`, for log messages
  label: string;
  normalizer: HookNormalizer<any, any>;
  createManager: (frookyAgent: FrookyAgent) => HookManager<any, any, any>;
};

const KIND_NAMES: Record<HookKind, string> = { java: "Java", objc: "Objective-C", swift: "Swift", native: "native" };

// A hook kind with its manager, see FrookyAgent.hookKinds
type LoadedHookKind = { kind: HookKind; label: string; normalizer: HookNormalizer<any, any>; manager: HookManager<any, any, any> };

// Loads hook configs, installs their hooks and collects the events.
export class FrookyAgent {
  private readonly eventSender: EventSender;
  private platform: Platform;
  // the platform's hook kinds, then native hooks
  private readonly hookKinds: LoadedHookKind[];
  private nativeHookManager: NativeHookManager;
  private readonly registry = new HookRegistry();
  private reportProgress?: (progress: HookProgress) => void;
  // The point in the target's startup at which its own code is loaded and about to run, e.g. on Android once the app's
  // class loader exists and before its Application class is loaded. Lookups of the target's classes, native hooks
  // without `early: true` and the Java frames of a native hook's stack trace wait for it. Resolved by the
  // platform's entry point, right away when attaching.
  public readonly targetReady: Promise<void>;
  public isTargetReady = false;
  private readonly targetReadyMarked: Promise<void>;
  // per hook manager and config loaded before targetReady: settles once the lookups at targetReady have run and their
  // hooks are installed
  private readonly targetReadyLookups: Promise<void>[] = [];
  // what stops the lookups of a declaration's entry, see LaterHooks.onRemoved
  private readonly lookupCancellations = new WeakMap<LoadedHookEntry, (() => void)[]>();
  private progressReportScheduled = false;

  constructor(
    platform: Platform,
    platformHookKinds: PlatformHookKind[],
    platformStackTrace: PlatformStackTrace,
    logLevel: LogLevel = DEFAULT_SETTING_LOG_LEVEL,
    logTo: LogTo = DEFAULT_SETTING_LOG_TO,
    reportProgress?: (progress: HookProgress) => void,
    targetReady: Promise<void> = Promise.resolve(),
    sendEvents?: (events: BaseEvent[]) => void,
    keepEmptyFields = false,
  ) {
    if (Process.pointerSize !== 8) {
      throw new Error(
        `[!] frooky supports only 64-bit processes (arm64, x86_64), but this process is ${Process.arch} (${Process.pointerSize * 8}-bit). An app that ships only 32-bit native libraries runs as a 32-bit process.`,
      );
    }
    this.eventSender = new EventSender({ ...(sendEvents ? { sendFn: sendEvents } : {}), keepEmptyFields });
    logger.setAgent(this);
    logger.setVerbosity(logLevel);
    logger.setLogTo(logTo);
    logger.info(`Agent init: ${platform} (${Process.platform}/${Process.arch}), pid ${Process.id}, Frida ${Frida.version}`);
    if (logger.isEnabled("debug")) logger.debug(`Target process:\n${JSON.stringify(Process, null, 2)}`);

    this.eventSender.start();

    this.platform = platform;
    this.reportProgress = reportProgress;
    this.targetReady = targetReady;
    this.targetReadyMarked = targetReady.then(() => {
      this.isTargetReady = true;
      try {
        platformStackTrace.prepare?.();
      } catch (e) {
        logger.warn(`Failed to prepare the stack traces at targetReady, native hooks' stack traces may lack Java frames: ${e}`);
      }
      markTargetReady();
      logger.info("targetReady: the app's code is loaded and about to run, installing the hooks that waited for it");
    });
    watchLinker();
    this.nativeHookManager = new NativeHookManager(platformStackTrace, this);
    this.hookKinds = [
      ...platformHookKinds.map(({ kind, label, normalizer, createManager }) => ({ kind, label, normalizer, manager: createManager(this) })),
      { kind: "native", label: "native hook", normalizer: new NativeHookNormalizer(), manager: this.nativeHookManager },
    ];
  }

  // The hook manager of a declaration, by its fingerprint, e.g. `objc:{...}`
  private managerOf(fingerprint: string): HookManager<any, any, any> {
    const kind = fingerprint.slice(0, fingerprint.indexOf(":"));
    return (this.hookKinds.find((hookKind) => hookKind.kind === kind) ?? this.hookKinds[this.hookKinds.length - 1]).manager;
  }

  // Resolves once targetReady has resolved and every hook of the configs loaded before it that waited for it is
  // installed, not found or waiting for its class or module
  public whenTargetReadyHandled(): Promise<void> {
    return this.targetReadyMarked.then(() => Promise.all(this.targetReadyLookups)).then(() => undefined);
  }

  // Sends a CrashReport when the process is about to die from a native exception, see installCrashReporter(). It
  // knows the hooks of every hook manager with native code: native, Objective-C and Swift hooks.
  public reportCrashes(report: (crash: CrashReport) => void): void {
    const lookups = this.hookKinds
      .map(({ manager }) => manager.crashHookLookup())
      .filter((lookup): lookup is CrashHookLookup => lookup !== undefined);
    installCrashReporter(combineCrashHookLookups(lookups), report);
  }

  // Loads configs concurrently. `configIds` are index-aligned with `inputFrookyConfigs`, see loadFrookyConfig().
  // Resolves once the configs are parsed and every hook that needs no event (targetReady, or a class or module that
  // loads) is resolved and installed: in spawn mode, the host resumes the app then. The other hooks keep resolving,
  // and the summary of a config is logged once its hooks are installed, not found or waiting.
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
    // also when no config was valid, so the host stops waiting for a report
    void loaded.then(() => this.scheduleProgressReport());
    return Promise.all(initializing).then(() => undefined);
  }

  // Loads a config and logs what changed, e.g. `Updated hooks.yaml: 1 new, 3 unchanged; hooked 2 methods`.
  // A config with a known `configId` (the host uses the hook file path) replaces the previous version
  // incrementally: unchanged hooks stay installed, removed ones are unhooked, new and changed ones are resolved.
  // Declarations that were not found are retried if `retryNotFound` is set or their declaration changed. An invalid config keeps the
  // previous version. The diff runs before the first `await`, so consecutive calls apply in order.
  public async loadFrookyConfig(inputFrookyConfig: InputFrookyConfig, configId?: string, retryNotFound = false) {
    const isReload = configId !== undefined && this.registry.has(configId);
    const summary = await this.applyFrookyConfig(inputFrookyConfig, configId, retryNotFound);
    this.scheduleProgressReport();
    const verb = !isReload ? "Loaded" : retryNotFound ? "Reloaded" : "Updated";
    logger.info(`${verb} ${describeConfig(inputFrookyConfig, configId)}: ${describeLoad(summary)}`);
  }

  // loadFrookyConfig() without the summary log. Adds a promise per hook manager to `initializing`, see
  // resolveAndRegisterHooks().
  private async applyFrookyConfig(
    inputFrookyConfig: InputFrookyConfig,
    configId?: string,
    retryNotFound = false,
    initializing?: Promise<void>[],
  ): Promise<LoadSummary> {
    const label = describeConfig(inputFrookyConfig, configId);
    logger.debug(`Parsing ${label}`);

    const declaredPlatform = inputFrookyConfig.metadata?.platform;
    if (declaredPlatform !== undefined && declaredPlatform.toLowerCase() !== this.platform.toLowerCase()) {
      logger.warn(
        `The platform declared in the frooky configuration does not match the actual platform (${this.platform}). Not all hooks may be valid.`,
      );
    }

    const frookySettings: FrookySettings = {
      hookSettings: { ...DEFAULT_HOOK_SETTINGS, ...inputFrookyConfig.hookSettings },
      decoderSettings: { ...DEFAULT_BASE_DECODER_SETTINGS, ...inputFrookyConfig.decoderSettings },
    };

    // e.g. an `objcClass` collection on Android, which no normalizer of this platform picks up
    const unsupportedKinds = new Set(
      inputFrookyConfig.hookCollections.map(collectionHookKind).filter((kind) => !this.hookKinds.some((hookKind) => hookKind.kind === kind)),
    );
    for (const kind of unsupportedKinds) {
      logger.warn(`Skipping the ${KIND_NAMES[kind]} hook collections of ${label}: ${this.platform} has no ${KIND_NAMES[kind]} hooks`);
    }

    const hooksByKind = new Map<HookKind, unknown[]>();
    for (const { kind, normalizer } of this.hookKinds) {
      logger.debug(`Normalizing '${kind}' hooks`);
      hooksByKind.set(kind, normalizer.normalizeHooks(inputFrookyConfig, frookySettings));
    }

    const id = this.registry.idOf(configId);
    const { entries, toResolve, removedEntries, ...counts } = diffConfig(this.registry.get(id), hooksByKind, retryNotFound);
    const allToResolve = [...toResolve.values()].flat();
    for (const { entry } of allToResolve) {
      // e.g. the lookup of a retried wildcard declaration, which keeps looking for more classes
      this.cancelLookups(entry);
      entry.state = "resolving";
    }
    // the lookups of removed declarations stop; hooks they install meanwhile are dropped once they resolve
    for (const { fingerprint, entry } of removedEntries) {
      if (entry.state === "installed" && entry.hooks) this.managerOf(fingerprint).unregisterHooks(entry.hooks);
      entry.state = "removed";
      this.cancelLookups(entry);
    }
    this.registry.set(id, entries);

    // e.g. `2 Java hooks and 1 native hook`; a platform kind without hooks in the config is left out
    const parsed = this.hookKinds
      .filter(({ kind }) => kind === "native" || (hooksByKind.get(kind)?.length ?? 0) > 0)
      .map(({ kind, label }) => plural(hooksByKind.get(kind)?.length ?? 0, label));
    logger.info(`Parsed ${label}: ${parsed.join(" and ")}, ${allToResolve.length} to resolve`);
    this.scheduleProgressReport();

    // resolve and install the new, changed and retried hooks
    const hookedCounts = await Promise.all(
      this.hookKinds.map(({ kind, manager }) => this.resolveAndRegisterHooks(manager, toResolve.get(kind) ?? [], kind, label, initializing)),
    );
    const hookedOf = (methods: boolean) =>
      this.hookKinds.reduce((count, { kind }, i) => (hooksMethods(kind) === methods ? count + hookedCounts[i] : count), 0);

    return {
      ...counts,
      hookedMethods: hookedOf(true),
      hookedFunctions: hookedOf(false),
      waiting: allToResolve.filter(({ entry }) => entry.state === "waiting").length,
      notFound: allToResolve.filter(({ entry }) => entry.state === "notFound").length,
    };
  }

  // Resolves and installs hooks and returns how many were installed once each hook is installed, not found, or waiting
  // for its class or module after the lookups at targetReady. A waiting hook is installed whenever that loads. A hook
  // whose entry was removed while it resolved (the config was reloaded) is not installed, or unhooked again. `source`
  // names the hook file in log messages. Adds a promise to `initializing`, before the first `await`, that resolves once
  // the hooks the first lookup decided are installed or not found.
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
    // adds to the hooks already installed, see LaterHooks
    const install = ({ entry }: HookToResolve, hooks: Hook[] | null) => {
      if (entry.state === "removed") {
        // hooks are installed while their class or module loads, see HookManager.resolveHooks()
        if (hooks) manager.unregisterHooks(hooks);
        return;
      }
      this.scheduleProgressReport();
      if (!hooks) {
        entry.state = "notFound";
        return;
      }
      const hookedCount = manager.registerHooks(hooks, source);
      countSuccessfulHooks += hookedCount;
      entry.hooks = entry.hooks ? [...entry.hooks, ...hooks] : hooks;
      entry.hookedCount = (entry.hookedCount ?? 0) + hookedCount;
      entry.state = "installed";
    };
    const reject = ({ inputHook, entry }: HookToResolve, reason: unknown) => {
      if (entry.state !== "resolving" && entry.state !== "waiting") return;
      entry.state = "notFound";
      logger.warn(`Failed to hook ${describeInputHook(inputHook)} (${source}): ${reason instanceof Error ? reason.message : String(reason)}`);
      this.scheduleProgressReport();
    };

    let resolutions: Resolution<Hook[] | null>[];
    // e.g. in a module that a module wildcard pattern matches and that loads after the declaration was installed
    const laterHooks: LaterHooks<Hook[]> = {
      wanted: (i) => hooksToResolve[i].entry.state !== "removed",
      add: (i, hooks) => install(hooksToResolve[i], hooks),
      onRemoved: (i, cancel) => {
        const { entry } = hooksToResolve[i];
        if (entry.state === "removed") cancel();
        else this.lookupCancellations.set(entry, [...(this.lookupCancellations.get(entry) ?? []), cancel]);
      },
    };
    try {
      resolutions = await manager.resolveHooks(
        hooksToResolve.map((hookToResolve) => hookToResolve.inputHook),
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

    // installs what the first lookup decided right away, the rest once the lookups at targetReady have run; resolves
    // with the hooks that still wait for their class or module then
    const lookedUp = resolutions.map((resolution, i): HookToResolve | undefined | Promise<HookToResolve | undefined> => {
      const hookToResolve = hooksToResolve[i];
      if (!(resolution instanceof Promise)) {
        install(hookToResolve, resolution as Hook[] | null);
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

  // Marks the hooks that are still resolving as waiting, and logs once per class or module they wait for
  private reportWaiting(hooksToResolve: HookToResolve[]): void {
    const waiting = hooksToResolve.filter(({ entry }) => entry.state === "resolving");
    if (waiting.length === 0) return;
    const lookups = new Set<string>();
    for (const { inputHook, entry } of waiting) {
      entry.state = "waiting";
      lookups.add(describeLookup(inputHook));
    }
    for (const lookup of lookups) {
      logger.info(`${lookup} isn't loaded yet. Its hooks are installed when it loads.`);
    }
    this.scheduleProgressReport();
  }

  // HookProgress across all loaded configs
  public hookProgress(): HookProgress {
    return this.registry.progress();
  }

  // Reports HookProgress to the host at most once per PROGRESS_INTERVAL_MS. The progress is read when the
  // report is sent, so it is always current.
  private scheduleProgressReport(): void {
    const reportProgress = this.reportProgress;
    if (!reportProgress || this.progressReportScheduled) return;
    this.progressReportScheduled = true;
    // also called on app threads, e.g. at targetReady
    setTimeoutOnJsThread(() => {
      this.progressReportScheduled = false;
      reportProgress(this.hookProgress());
    }, PROGRESS_INTERVAL_MS);
  }

  // `hook` is the hook that recorded `event` and `decodeMs` the time it spent decoding its values, both for
  // hookStatistics()
  public addEventToLog(event: LogEvent | HookEvent, hook?: Hook, decodeMs: number = 0): void {
    this.eventSender.push(event);
    if (hook) this.registry.countEvent(hook, decodeMs);
  }

  // For the host before it unloads the agent: removes the hooks whose removal at unload can crash the app
  // (see AndroidHookManager.prepareDetach()), flushes pending logs and queued events, and stops the event sender.
  public async prepareDetach(): Promise<void> {
    await Promise.all(this.hookKinds.map(({ manager }) => manager.prepareDetach()));
    logger.flush();
    this.eventSender.stop();
    this.eventSender.flushNow();
  }

  // Every hook declaration of the loaded configs, see HookStatistic
  public hookStatistics(): HookStatistic[] {
    return this.registry.statistics((fingerprint) => this.managerOf(fingerprint));
  }
}
