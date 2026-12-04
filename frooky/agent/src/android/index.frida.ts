import Java from "frida-java-bridge";
import { FrookyAgent } from "../FrookyAgent";
import { DEFAULT_SETTING_LOG_TO } from "../shared/defaultValues";
import { InputFrookyConfig } from "../shared/frookyConfig";
import { AndroidStackTrace } from "./androidStackTrace";
import { javaHookKind } from "./javaHookKind";
import { TargetReady } from "./targetReady";

if (!Java.available) {
  throw new Error("[!] The agent is not run on an Android device. Make sure to run this version of the frooky agent on Android.");
}

//%%% REPLACE START
const frookyConfigs: InputFrookyConfig[] = [{}] as InputFrookyConfig[];
//%%% REPLACE STOP

const targetReady = new TargetReady();
const frookyAgent = new FrookyAgent(
  "Android",
  [javaHookKind(targetReady)],
  AndroidStackTrace,
  "debug",
  DEFAULT_SETTING_LOG_TO,
  undefined,
  targetReady.promise,
);
frookyAgent.loadFrookyConfigs(frookyConfigs);
