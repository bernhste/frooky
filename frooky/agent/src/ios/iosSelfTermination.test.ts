import type { SelfTerminationReport } from "../gum/selfTermination";
import { watchSelfTermination } from "../gum/selfTermination";
import { waitUntil } from "../shared/testSupport";
import { IosStackTrace } from "./iosStackTrace";
import { findTypeMethods } from "./swift/swiftMethodSymbols";

// Swift functions of the iOS target app (tests/target-apps/ios/value-passing).
function appFunction(type: string, name: string): NativePointer {
  for (const module of Process.enumerateModules()) {
    if (!module.path.includes(".app/") || !module.name.startsWith("MASTestApp")) continue;
    const method = findTypeMethods(module, `MASTestApp.${type}`).find((candidate) => candidate.name.includes(`.${name}(`));
    if (method) return method.address;
  }
  throw new Error(`${type}.${name}() is not in the target app`);
}

const pthreadCreate = new NativeFunction(Module.getGlobalExportByName("pthread_create"), "int", ["pointer", "pointer", "pointer", "pointer"]);
const pthreadJoin = new NativeFunction(Module.getGlobalExportByName("pthread_join"), "int", ["pointer", "pointer"]);

describe("watchSelfTermination() in an iOS app", () => {
  // A function of the app stands in for exit(), which would end the test process.
  it("reports a call on an app thread with the app's stack and lets the thread go on", async () => {
    const reports: SelfTerminationReport[] = [];
    let received = false;
    const watch = watchSelfTermination({
      stackTrace: IosStackTrace,
      terminators: [{ name: "exit", address: appFunction("MastgLicense", "isValid") }],
      receiptTimeoutMs: 10_000,
      deliver: (report, markReceived) => {
        reports.push(report);
        setTimeout(() => {
          received = true;
          markReceived();
        }, 50);
      },
    });
    Interceptor.flush();
    const thread = Memory.alloc(Process.pointerSize);
    try {
      pthreadCreate(thread, NULL, appFunction("MastgSwiftApis", "callLicense"), NULL);
      await waitUntil(() => received, "the report to be received");
      pthreadJoin(thread.readPointer(), NULL);

      expect(reports.map(({ call }) => call)).toEqual(["exit(9701)"]);
      expect(reports[0].nativeStackTrace[0]).toMatch(/callLicense/);
    } finally {
      watch.detach();
      Interceptor.flush();
    }
  });
});
