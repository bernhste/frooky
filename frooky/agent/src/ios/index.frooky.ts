import { createRpcExports } from "../shared/entryPoint";
import { iosPlatform } from "./platform";

rpc.exports = createRpcExports(iosPlatform);
