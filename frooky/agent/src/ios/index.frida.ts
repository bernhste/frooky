import ObjC from "frida-objc-bridge";
import { FrookyAgent } from "../FrookyAgent";
import { DEFAULT_SETTING_LOG_TO } from "../shared/defaultValues";
import { InputFrookyConfig } from "../shared/frookyConfig";
import { IOS_NOT_AVAILABLE, iosHookKinds } from "./iosHookKinds";
import { IosStackTrace } from "./iosStackTrace";

if (!ObjC.available) {
  throw new Error(IOS_NOT_AVAILABLE);
}

//%%% REPLACE START
const frookyConfigs: InputFrookyConfig[] = [{}] as InputFrookyConfig[];
//%%% REPLACE STOP

const frookyAgent = new FrookyAgent("iOS", iosHookKinds(), IosStackTrace, "debug", DEFAULT_SETTING_LOG_TO);
frookyAgent.loadFrookyConfigs(frookyConfigs);
