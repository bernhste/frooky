import ObjC from "frida-objc-bridge";
import { FrookyAgent } from "../FrookyAgent";
import { InputFrookyConfig } from "../shared/frookyConfig";
import { IOS_NOT_AVAILABLE, iosHookKinds } from "./iosHookKinds";
import { IosStackTrace } from "./iosStackTrace";

if (!ObjC.available) {
  throw new Error(IOS_NOT_AVAILABLE);
}

//%%% REPLACE START
const frookyConfigs: InputFrookyConfig[] = [{}] as InputFrookyConfig[];
//%%% REPLACE STOP

const frookyAgent = new FrookyAgent("iOS", iosHookKinds(), IosStackTrace, "debug");
frookyAgent.loadFrookyConfigs(frookyConfigs);
