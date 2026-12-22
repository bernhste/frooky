import { FrookyAgent } from "../FrookyAgent";
import { DEFAULT_SETTING_LOG_LEVEL } from "./defaultValues";
import type { InputFrookyConfig } from "./frookyConfig";
import type { Hook } from "./hook/hook";
import type { HookKindDefinition } from "./hook/hookKind";
import type { LogLevel } from "./logger";
import type { Readiness, TargetPlatform } from "./platform";
import type { PlatformStackTrace } from "./platformStackTrace";
import type { UserScriptBridge } from "./userScript";
import { runUserScript } from "./userScript";

export type PlatformSpec = {
  platform: TargetPlatform;
  assertAvailable: () => void;
  hookKinds: () => HookKindDefinition[];
  stackTrace: PlatformStackTrace;
  readiness: () => Readiness;
  // The installed hooks that can't record a call on this device.
  unrecordableHooks?: (hooks: Hook[]) => Hook[];
  userScriptGlobals: (source: string) => UserScriptBridge[] | Promise<UserScriptBridge[]>;
};

export function createRpcExports(spec: PlatformSpec): RpcExports {
  let frookyAgent: FrookyAgent | undefined;

  const initializedFrookyAgent = (): FrookyAgent => {
    if (!frookyAgent) {
      throw new Error("[!] frookyAgent is not initialized. Call initFrookyAgent() first.");
    }
    return frookyAgent;
  };

  // RPC calls run on Frida's JS thread. In spawn mode the host resumes the app once loadFrookyConfigs() has replied.
  return {
    async loadUserScript(name: string, source: string) {
      spec.assertAvailable();
      runUserScript(name, source, await spec.userScriptGlobals(source));
    },
    initFrookyAgent(logLevel?: LogLevel, keepEmptyFields?: boolean, reportSelfTermination?: boolean, fridaTypes?: boolean) {
      spec.assertAvailable();
      if (frookyAgent) {
        throw new Error("[!] frookyAgent is already initialized.");
      }
      frookyAgent = new FrookyAgent({
        platform: spec.platform,
        hookKinds: spec.hookKinds(),
        stackTrace: spec.stackTrace,
        readiness: spec.readiness(),
        unrecordableHooks: spec.unrecordableHooks,
        logLevel: logLevel ?? DEFAULT_SETTING_LOG_LEVEL,
        reportProgress: (progress) => send({ frooky: "progress", ...progress }),
        keepEmptyFields: keepEmptyFields ?? false,
        fridaTypes: fridaTypes ?? false,
      });
      if (reportSelfTermination) {
        frookyAgent.reportSelfTermination((termination, received) => {
          recv("selfTerminationReceived", received);
          send({ frooky: "selfTermination", ...termination });
        });
      }
      frookyAgent.reportCrashes((crash) => send({ frooky: "crash", ...crash }));
    },
    loadFrookyConfigs(frookyConfigs: InputFrookyConfig[], configIds?: string[]) {
      return initializedFrookyAgent()
        .loadFrookyConfigs(frookyConfigs, configIds)
        .catch((e) => console.error(`Error loading frooky configs: ${String(e)}`));
    },
    hookStatistics() {
      return initializedFrookyAgent().hookStatistics();
    },
    hookSummary() {
      return initializedFrookyAgent()
        .hookSummary()
        .map(({ hookFile, kind, target, state, recorded, filtered, waitsFor, reason }) => ({
          hookFile,
          kind,
          ...target,
          state,
          recorded,
          filtered,
          waitsFor,
          reason,
        }));
    },
    checkFrookyConfigs(frookyConfigs: InputFrookyConfig[], configIds?: string[]) {
      return initializedFrookyAgent().checkFrookyConfigs(frookyConfigs, configIds);
    },
    prepareDetach() {
      return frookyAgent?.prepareDetach();
    },
    updateFrookyConfig(configId: string, frookyConfig: InputFrookyConfig, retryNotFound?: boolean) {
      return initializedFrookyAgent()
        .loadFrookyConfig(frookyConfig, configId, retryNotFound ?? false)
        .catch((e) => console.error(`Error updating frooky config: ${String(e)}`));
    },
  };
}

export function createStandalone(spec: PlatformSpec, frookyConfigs: InputFrookyConfig[], configIds?: string[]): FrookyAgent {
  spec.assertAvailable();
  const frookyAgent = new FrookyAgent({
    platform: spec.platform,
    hookKinds: spec.hookKinds(),
    stackTrace: spec.stackTrace,
    readiness: spec.readiness(),
    unrecordableHooks: spec.unrecordableHooks,
    logLevel: "debug",
  });
  void frookyAgent.loadFrookyConfigs(frookyConfigs, configIds);
  return frookyAgent;
}
