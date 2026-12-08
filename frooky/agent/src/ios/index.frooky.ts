// Must run before any lazy import of frida-swift-bridge, whose lib/macho.js runs at import time.
import "./swift/swiftBridgeWorkarounds";
import ObjC from "frida-objc-bridge";
import { FrookyAgent } from "../FrookyAgent";
import { DEFAULT_SETTING_LOG_LEVEL, DEFAULT_SETTING_LOG_TO } from "../shared/defaultValues";
import { InputFrookyConfig } from "../shared/frookyConfig";
import { LogLevel, LogTo } from "../shared/logger";
import { runUserScript } from "../shared/userScript";
import { IOS_NOT_AVAILABLE, iosHookKinds } from "./iosHookKinds";
import { IosStackTrace } from "./iosStackTrace";

let frookyAgent: FrookyAgent | undefined;

function assertIos(): void {
  if (!ObjC.available) throw new Error(IOS_NOT_AVAILABLE);
}

function initializedFrookyAgent(): FrookyAgent {
  if (!frookyAgent) {
    throw new Error("[!] frookyAgent is not initialized. Call initFrookyAgent() first.");
  }
  return frookyAgent;
}

// RPC calls run on Frida's JS thread. iOS has no targetReady point, so unloaded classes are looked up again when modules load (see typeLookup.ts).
rpc.exports = {
  // Shares the agent's bridges with -l scripts so both see the same classes and replaced methods.
  async loadUserScript(name: string, source: string) {
    assertIos();
    const globals: { module: string; global: string; value: unknown }[] = [{ module: "frida-objc-bridge", global: "ObjC", value: ObjC }];
    if (source.includes("Swift") || source.includes("frida-swift-bridge")) {
      const { default: Swift } = await import("frida-swift-bridge");
      globals.push({ module: "frida-swift-bridge", global: "Swift", value: Swift });
    }
    runUserScript(name, source, globals);
  },
  initFrookyAgent(logLevel?: LogLevel, logTo?: LogTo, keepEmptyFields?: boolean) {
    assertIos();
    if (frookyAgent) {
      throw new Error("[!] frookyAgent is already initialized.");
    }
    frookyAgent = new FrookyAgent(
      "iOS",
      iosHookKinds(),
      IosStackTrace,
      logLevel ?? DEFAULT_SETTING_LOG_LEVEL,
      logTo ?? DEFAULT_SETTING_LOG_TO,
      // Progress messages are objects, unlike event batches (arrays).
      (progress) => send({ frooky: "progress", ...progress }),
      undefined,
      undefined,
      keepEmptyFields ?? false,
    );
    frookyAgent.reportCrashes((crash) => send({ frooky: "crash", ...crash }));
  },
  // In spawn mode, the host resumes the app once this promise resolves.
  loadFrookyConfigs(frookyConfigs: InputFrookyConfig[], configIds?: string[]) {
    return initializedFrookyAgent()
      .loadFrookyConfigs(frookyConfigs, configIds)
      .catch((e) => console.error(`Error loading frooky configs: ${String(e)}`));
  },
  hookStatistics() {
    return initializedFrookyAgent().hookStatistics();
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
