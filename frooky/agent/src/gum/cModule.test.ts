import { canCompileCModule, itWithCModule } from "../shared/testSupport";
import { cModuleUnavailableReason, compileCModule } from "./cModule";

describe("cModuleUnavailableReason()", () => {
  it("gives a reason only where code signing is required", () => {
    expect(cModuleUnavailableReason("required")).toMatch(/code signing is required/);
    expect(cModuleUnavailableReason("optional")).toBeUndefined();
  });
});

describe("compileCModule()", () => {
  itWithCModule("compiles C code and passes the symbols on", () => {
    const cm = compileCModule("extern int getpid (void); int own_pid (void) { return getpid (); }", {
      getpid: Module.getGlobalExportByName("getpid"),
    });

    expect(new NativeFunction(cm.own_pid, "int", [])()).toBe(Process.id);
  });

  (canCompileCModule ? it.skip : it)("throws where code signing is required", () => {
    expect(() => compileCModule("int one (void) { return 1; }")).toThrow(/code signing is required/);
  });
});
