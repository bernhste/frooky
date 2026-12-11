import Java from "frida-java-bridge";
import { PlatformSpec } from "../shared/entryPoint";
import { AndroidStackTrace } from "./androidStackTrace";
import { awaitGcInstrumentation } from "./javaBridgeWorkarounds";
import { androidHookKinds } from "./javaHookKind";
import { TargetReady } from "./targetReady";

export const ANDROID_NOT_AVAILABLE = "[!] The agent is not run on an Android device. Make sure to run this version of the frooky agent on Android.";

export const androidPlatform: PlatformSpec = {
  platform: "android",
  assertAvailable() {
    if (!Java.available) throw new Error(ANDROID_NOT_AVAILABLE);
  },
  hookKinds: androidHookKinds,
  stackTrace: AndroidStackTrace,
  readiness: () => new TargetReady(),
  // Share the agent's frida-java-bridge with -l scripts; two bridges in one process recurse into each other's replacements.
  userScriptGlobals() {
    awaitGcInstrumentation();
    return [{ module: "frida-java-bridge", global: "Java", value: Java }];
  },
};
