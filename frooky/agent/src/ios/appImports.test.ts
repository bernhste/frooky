import type { Hook } from "../shared/hook/hook";
import { canCompileCModule } from "../shared/testSupport";
import { unrecordableHooks } from "./appImports";

const hookOf = (module: string, name: string) => ({ name, address: Process.getModuleByName(module).getExportByName(name) }) as unknown as Hook;

describe("unrecordableHooks()", () => {
  it("names the functions of iOS that the app doesn't call itself, only without a jailbreak", () => {
    Module.load("/usr/lib/libsqlite3.dylib");
    // The iOS target app calls CC_SHA256() and no function of SQLite.
    const hooks = [
      hookOf("libcommonCrypto.dylib", "CC_SHA256"),
      hookOf("libsqlite3.dylib", "sqlite3_step"),
      { name: "app code", address: Process.mainModule.base } as unknown as Hook,
      { name: "objc", address: Process.getModuleByName("Foundation").base, objcClass: "NSString" } as unknown as Hook,
    ];

    const names = unrecordableHooks(hooks).map((hook) => (hook as unknown as { name: string }).name);

    expect(names).toEqual(canCompileCModule ? [] : ["sqlite3_step"]);
  });
});
