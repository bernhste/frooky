import { FrookyAgent } from "./FrookyAgent";
import { nativeHookKind } from "./native/nativeHookKind";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "./shared/defaultValues";
import type { BaseEvent } from "./shared/event/baseEvent";
import { HookEvent } from "./shared/event/hookEvent";
import type { InputFrookyConfig } from "./shared/frookyConfig";
import type { Hook } from "./shared/hook/hook";
import type { HookProgress } from "./shared/hook/hookDescriptions";
import type { HookKindDefinition } from "./shared/hook/hookKind";
import { defineHookKind } from "./shared/hook/hookKind";
import type { HookManager } from "./shared/hook/hookManager";
import type { InputJavaHookCollection } from "./shared/inputParsing/inputJavaHookCollection";
import { isJavaHookCollection } from "./shared/inputParsing/inputJavaHookCollection";
import type { LogLevel } from "./shared/logger";
import { logger } from "./shared/logger";
import type { Readiness } from "./shared/platform";
import { ImmediateReadiness } from "./shared/platform";
import type { PlatformStackTrace } from "./shared/platformStackTrace";

export class TestEvent extends HookEvent {
  readonly kind = "native";

  constructor(readonly label: string) {
    super();
  }

  protected targetFields(): Record<string, unknown> {
    return { label: this.label };
  }

  describeTarget(): string {
    return this.label;
  }
}

export const fakeStackTrace: PlatformStackTrace = { build: () => ({ javaStackTrace: [], nativeStackTrace: [] }) };

export function fakeHook(overrides: Partial<Hook> = {}): Hook {
  return { hookSettings: DEFAULT_HOOK_SETTINGS, decoderSettings: DEFAULT_BASE_DECODER_SETTINGS, ...overrides };
}

// FrookyAgent only calls resolveHooks()/registerHooks()/unregisterHooks()/prepareDetach() on the platform hook manager
export function fakePlatformHookManager(): {
  resolveHooks: Mock;
  registerHooks: Mock;
  unregisterHooks: Mock;
  describeInstalledHook: Mock;
  hookTarget: Mock;
  otherHooksOnSameFunction: Mock;
  prepareDetach: Mock;
} {
  return {
    resolveHooks: fn(async (): Promise<Promise<Hook[] | null>[]> => []),
    registerHooks: fn((): number => 0),
    unregisterHooks: fn((): void => {}),
    describeInstalledHook: fn((): string | undefined => undefined),
    hookTarget: fn((): Record<string, unknown> | undefined => undefined),
    otherHooksOnSameFunction: fn((): Hook[] => []),
    prepareDetach: fn(async (): Promise<void> => {}),
  };
}

// resolves every normalized hook (a string in these tests) to one fake hook tagged with its name
export function fakeResolvingHookManager(): {
  resolveHooks: Mock;
  registerHooks: Mock;
  unregisterHooks: Mock;
  describeInstalledHook: Mock;
  hookTarget: Mock;
  otherHooksOnSameFunction: Mock;
  prepareDetach: Mock;
} {
  const manager = fakePlatformHookManager();
  manager.resolveHooks.mockImplementation(async (declarations: string[]) =>
    declarations.map((name) => Promise.resolve([fakeHook({ returns: { type: name } as Hook["returns"] })])),
  );
  manager.registerHooks.mockImplementation((hooks: Hook[]) => hooks.length);
  manager.hookTarget.mockImplementation((hook: Hook) => ({ method: hook.returns?.type }));
  return manager;
}

export function resolvedNames(call: unknown[]): string[] {
  return call[0] as string[];
}

export function hookNames(call: unknown[]): string[] {
  return (call[0] as Hook[]).map((hook) => hook.returns!.type);
}

type FakeJavaHook = string | { javaClass: string; method: string; classLoader?: string };

export function fakeNormalizeCollection(normalizedHooks: unknown[] = []): Mock {
  return fn(() => normalizedHooks);
}

export const createdAgents: FrookyAgent[] = [];

export function fakeJavaHookKind(normalizeCollection: Mock, manager: HookManager<any, any, any>): HookKindDefinition {
  return defineHookKind<FakeJavaHook, InputJavaHookCollection>({
    kind: "java",
    name: "Java",
    hooksMethods: true,
    isCollection: isJavaHookCollection,
    supportedSettings: {
      maxStackFrames: true,
      nativeStackTrace: false,
      javaStackTrace: true,
      callerFilter: true,
      installEarly: false,
    },
    normalizeCollection: normalizeCollection as unknown as () => FakeJavaHook[],
    createManager: () => manager,
    describeTarget: (hook: FakeJavaHook) => (typeof hook === "string" ? hook : `${hook.javaClass}.${hook.method}`),
    lookupKey: (hook: FakeJavaHook) =>
      typeof hook === "string" ? hook : hook.classLoader ? `${hook.javaClass}@${hook.classLoader}` : hook.javaClass,
    describeLookup: (hook: FakeJavaHook) =>
      typeof hook === "string"
        ? `Java class '${hook}'`
        : `Java class '${hook.javaClass}'${hook.classLoader ? ` from class loader '${hook.classLoader}'` : ""}`,
  });
}

export function createAgent(
  normalizeCollection: Mock,
  manager: HookManager<any, any, any>,
  reportProgress?: (progress: HookProgress) => void,
  readiness: Readiness = ImmediateReadiness,
  sendEvents: (events: BaseEvent[]) => void = () => {},
  logLevel: LogLevel = "none",
): { agent: FrookyAgent; manager: HookManager<any, any, any> } {
  const agent = new FrookyAgent({
    platform: "android",
    hookKinds: [fakeJavaHookKind(normalizeCollection, manager), nativeHookKind(fakeStackTrace, "android")],
    stackTrace: fakeStackTrace,
    readiness,
    logLevel, // default "none" keeps the constructor's own logging quiet; tests assert on logger.* directly
    reportProgress,
    sendEvents,
  });
  createdAgents.push(agent);
  return { agent, manager };
}

export function makeConfig(overrides: Partial<InputFrookyConfig> = {}): InputFrookyConfig {
  return {
    metadata: { name: "Test Config", platform: "Android" },
    settings: { ...DEFAULT_HOOK_SETTINGS, ...DEFAULT_BASE_DECODER_SETTINGS },
    hookCollections: [{ javaClass: "com.example.Test", hooks: [] }],
    ...overrides,
  };
}

export let warnSpy: Mock;
export let errorSpy: Mock;
export let infoSpy: Mock;

// the per-load summary lines, without the target and parsing info lines
export const summaryLogs = () => infoSpy.mock.calls.map((call) => String(call[0])).filter((msg) => /^(Loaded|Updated|Reloaded) /.test(msg));

// Call it in the describe() of a test file: it spies on the logger for each test, and detaches the agents of createAgent().
export function useLoggerSpies(): void {
  beforeEach(() => {
    warnSpy = spyOn(logger, "warn");
    errorSpy = spyOn(logger, "error");
    infoSpy = spyOn(logger, "info");
  });

  afterEach(async () => {
    await Promise.all(createdAgents.splice(0).map((agent) => agent.prepareDetach()));
    warnSpy.mockRestore();
    errorSpy.mockRestore();
    infoSpy.mockRestore();
  });
}
