import type { AgentContext } from "../../../shared/hook/agentContext";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../../../shared/defaultValues";
import type { SwiftHookDeclaration, SwiftTypeKind } from "../../../shared/hook/hookDeclaration";
import type { Resolution } from "../../../shared/hook/hookManager";
import { isWaiting } from "../../../shared/hook/hookManager";
import { logger } from "../../../shared/logger";
import type { PlatformStackTrace } from "../../../shared/platformStackTrace";
import { HANG_TIMEOUT_MS, untilHooked } from "../../../shared/testSupport";
import { IosStackTrace } from "../../iosStackTrace";
import type { SwiftHook } from "./swiftHook";
import { describeSwiftHook } from "./swiftHook";
import type { SwiftHookEvent } from "./swiftHookEvent";
import { SwiftHookManager } from "./swiftHookManager";

// Swift types in the iOS target app (tests/target-apps/ios/value-passing).
export const TARGET_APP = "MASTestApp";
export const SERVICE = `${TARGET_APP}.MastgSwiftService`;
export const STRUCT = `${TARGET_APP}.MastgTest`;
export const ENUM = `${TARGET_APP}.MastgDirection`;
export const CHECKSUM = `${TARGET_APP}.MastgCrypto.Legacy.Checksum`;
export const CATALOG = `${TARGET_APP}.MastgAbiCatalog`;
// int(1) to int(9) of MastgAbiCatalog: 0x0A0A0A0A0A0A0A01 to ...09.
export const CATALOG_INT_1 = "723401728380766721";
export const CATALOG_INTS = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((k) => (723401728380766720n + BigInt(k)).toString());
export const SWIFT_APIS = `${TARGET_APP}.MastgSwiftApis`;

export const stackTrace: PlatformStackTrace = { build: () => ({ javaStackTrace: [], nativeStackTrace: [] }) };

export function swiftHook(
  swiftKind: SwiftTypeKind,
  swiftType: string,
  method: string,
  overrides: Partial<SwiftHookDeclaration> = {},
): SwiftHookDeclaration {
  return { swiftKind, swiftType, method, hookSettings: DEFAULT_HOOK_SETTINGS, decoderSettings: DEFAULT_BASE_DECODER_SETTINGS, ...overrides };
}

export async function resultsOf<T>(resolutions: Resolution<T>[]): Promise<T[]> {
  return Promise.all(
    resolutions.map(async (resolution) => {
      const result = await resolution;
      if (isWaiting(result)) throw new Error("expected a result, not a hook that waits for its type");
      return result;
    }),
  );
}

export async function resolve(declaration: SwiftHookDeclaration): Promise<{ hooks: SwiftHook[] | null; warnings: string[] }> {
  const manager = new SwiftHookManager(stackTrace, {} as AgentContext);
  const warnSpy = spyOn(logger, "warn");
  try {
    const [hooks] = await resultsOf(await manager.resolveHooks([declaration]));
    return { hooks, warnings: warnSpy.mock.calls.map(([message]) => String(message)) };
  } finally {
    warnSpy.mockRestore();
  }
}

export const targetsOf = (hooks: SwiftHook[] | null) => (hooks ?? []).map(describeSwiftHook).sort();

export function smallString(text: string): [UInt64, UInt64] {
  let first = 0n;
  let second = (0xen << 60n) | (BigInt(text.length) << 56n);
  for (let i = 0; i < text.length; i++) {
    const byte = BigInt(text.charCodeAt(i));
    if (i < 8) first |= byte << BigInt(i * 8);
    else second |= byte << BigInt((i - 8) * 8);
  }
  return [uint64(first.toString()), uint64(second.toString())];
}

export async function eventsOf(
  declaration: SwiftHookDeclaration,
  call: (address: NativePointer) => void,
  recorded: (events: SwiftHookEvent[]) => boolean = (events) => events.length > 0,
): Promise<SwiftHookEvent[]> {
  const events: SwiftHookEvent[] = [];
  const agent = { addEventToLog: (event: SwiftHookEvent) => events.push(event) } as unknown as AgentContext;
  const manager = new SwiftHookManager(stackTrace, agent);
  const warnSpy = spyOn(logger, "warn");
  let hooks: SwiftHook[] | null;
  let registered = 0;
  let warnings: string[];
  try {
    [hooks] = await resultsOf(await manager.resolveHooks([declaration]));
    if (hooks?.length) registered = manager.registerHooks(hooks);
  } finally {
    warnings = warnSpy.mock.calls.map(([message]) => String(message));
    warnSpy.mockRestore();
  }
  if (!hooks?.length) {
    throw new Error(`${declaration.swiftType} ${declaration.method} resolved to no hook: ${JSON.stringify(warnings)}`);
  }
  if (registered !== hooks.length) {
    throw new Error(`${declaration.swiftType} ${declaration.method} registered ${registered}/${hooks.length}: ${JSON.stringify(warnings)}`);
  }
  try {
    await untilHooked(
      () => call(hooks[0].address),
      () => recorded(events),
    );
  } finally {
    manager.unregisterHooks(hooks);
  }
  return events;
}

export async function appCaller(kind: SwiftTypeKind, type: string, name: string): Promise<() => void> {
  const [caller] = (await resolve(swiftHook(kind, type, name))).hooks!;
  const call = new NativeFunction(caller.address, "int64", []);
  return () => call();
}

export async function eventsOfCallers(
  declaration: SwiftHookDeclaration,
  callerNames: string[],
  callerType = CATALOG,
  callerKind: SwiftTypeKind = "enum",
): Promise<SwiftHookEvent[]> {
  const callers: (() => void)[] = [];
  for (const name of callerNames) callers.push(await appCaller(callerKind, callerType, name));
  const events = await eventsOf(
    declaration,
    () => callers.forEach((call) => call()),
    (events) => events.length >= callerNames.length,
  );
  return events.slice(-callerNames.length);
}

export async function eventsOfApi(
  declaration: SwiftHookDeclaration,
  callerName: string,
  recorded: (event: SwiftHookEvent) => boolean,
): Promise<SwiftHookEvent[]> {
  const caller = await appCaller("enum", SWIFT_APIS, callerName);
  return eventsOf(declaration, caller, (events) => events.some(recorded));
}

export async function apiEvent(
  declaration: SwiftHookDeclaration,
  callerName: string,
  isCall: (event: SwiftHookEvent) => boolean,
): Promise<SwiftHookEvent | undefined> {
  return (await eventsOfApi(declaration, callerName, isCall)).find(isCall);
}

export const firstArg = (event: SwiftHookEvent) => event.argsIn?.[0]?.value;

export const valuesOf = (events: SwiftHookEvent[]) => events.map((event) => [(event.argsIn ?? []).map((arg) => arg.value), event.returnValue?.value]);

export const RECORD_TEST_TIMEOUT_MS = HANG_TIMEOUT_MS + 10_000;

function describeEvent(event: SwiftHookEvent): string {
  const args = (event.argsIn ?? []).map((arg) => `${arg.name ? `${arg.name}=` : ""}${JSON.stringify(arg.value)}`).join(", ");
  const stack = event.stackTrace?.nativeStackTrace.length ? " with a native stack trace" : "";
  return `${args} -> ${JSON.stringify(event.returnValue?.value)}${stack}`;
}

export async function recordCalls(
  declarations: SwiftHookDeclaration[],
  methodName: string,
  call: (address: NativePointer) => void,
): Promise<{ hooks: number; events: string[]; logged: string[] }> {
  const events: SwiftHookEvent[] = [];
  const agent = { addEventToLog: (event: SwiftHookEvent) => events.push(event) } as unknown as AgentContext;
  const manager = new SwiftHookManager(IosStackTrace, agent);
  const hooks = (await resultsOf(await manager.resolveHooks(declarations)))
    .flat()
    .filter((hook): hook is SwiftHook => hook?.methodName === methodName);
  const logged: string[] = [];
  const errorSpy = spyOn(logger, "error");
  const warnSpy = spyOn(logger, "warn");
  try {
    manager.registerHooks(hooks);
    await untilHooked(
      () => call(hooks[0].address),
      () => events.length > 0,
    ).catch(() => undefined);
  } finally {
    manager.unregisterHooks(hooks);
    logged.push(...[...errorSpy.mock.calls, ...warnSpy.mock.calls].map(([message]) => String(message)));
    errorSpy.mockRestore();
    warnSpy.mockRestore();
  }
  return { hooks: hooks.length, events: events.map(describeEvent).sort(), logged };
}
