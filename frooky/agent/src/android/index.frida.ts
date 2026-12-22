import { createStandalone } from "../shared/entryPoint";
import type { InputFrookyConfig } from "../shared/frookyConfig";
import { androidPlatform } from "./platform";

//%%% REPLACE START
const frookyConfigs: InputFrookyConfig[] = [{}] as InputFrookyConfig[];
const frookyConfigIds: string[] = [];
//%%% REPLACE STOP

createStandalone(androidPlatform, frookyConfigs, frookyConfigIds);
