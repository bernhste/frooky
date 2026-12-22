import ObjC from "frida-objc-bridge";
import type { PlatformSpec } from "../shared/entryPoint";
import { ImmediateReadiness } from "../shared/platform";
import type { UserScriptBridge } from "../shared/userScript";
import { unrecordableHooks } from "./appImports";
import { IOS_NOT_AVAILABLE, iosHookKinds } from "./iosHookKinds";
import { IosStackTrace } from "./iosStackTrace";

export const iosPlatform: PlatformSpec = {
  platform: "ios",
  assertAvailable() {
    if (!ObjC.available) throw new Error(IOS_NOT_AVAILABLE);
  },
  hookKinds: iosHookKinds,
  stackTrace: IosStackTrace,
  readiness: () => ImmediateReadiness,
  unrecordableHooks,
  // Share the agent's bridges with -l scripts so both see the same classes and replaced methods.
  async userScriptGlobals(source: string) {
    const globals: UserScriptBridge[] = [{ module: "frida-objc-bridge", global: "ObjC", value: ObjC }];
    if (source.includes("Swift") || source.includes("frida-swift-bridge")) {
      const { default: Swift } = await import("frida-swift-bridge");
      globals.push({ module: "frida-swift-bridge", global: "Swift", value: Swift });
    }
    return globals;
  },
};
