import Java from "frida-java-bridge";
import { FrookyAgent } from "../FrookyAgent";
import { InputFrookyConfig } from "../shared/frookyConfig";
import { AndroidStackTrace } from "./androidStackTrace";
import { androidHookKinds } from "./javaHookKind";
import { TargetReady } from "./targetReady";

if (!Java.available) {
  throw new Error("[!] The agent is not run on an Android device. Make sure to run this version of the frooky agent on Android.");
}

//%%% REPLACE START
const frookyConfigs: InputFrookyConfig[] = [{}] as InputFrookyConfig[];
//%%% REPLACE STOP

const targetReady = new TargetReady();
const frookyAgent = new FrookyAgent("Android", androidHookKinds(targetReady), AndroidStackTrace, "debug", undefined, targetReady.promise);
frookyAgent.loadFrookyConfigs(frookyConfigs);
