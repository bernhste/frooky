import { createRpcExports } from "../shared/entryPoint";
import { androidPlatform } from "./platform";

rpc.exports = createRpcExports(androidPlatform);
