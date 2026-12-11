import { createStandalone } from "../shared/entryPoint";
import { InputFrookyConfig } from "../shared/frookyConfig";
import { androidPlatform } from "./platform";

//%%% REPLACE START
const frookyConfigs: InputFrookyConfig[] = [{}] as InputFrookyConfig[];
//%%% REPLACE STOP

createStandalone(androidPlatform, frookyConfigs);
