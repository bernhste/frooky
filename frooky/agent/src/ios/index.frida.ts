import { createStandalone } from "../shared/entryPoint";
import { InputFrookyConfig } from "../shared/frookyConfig";
import { iosPlatform } from "./platform";

//%%% REPLACE START
const frookyConfigs: InputFrookyConfig[] = [{}] as InputFrookyConfig[];
//%%% REPLACE STOP

createStandalone(iosPlatform, frookyConfigs);
