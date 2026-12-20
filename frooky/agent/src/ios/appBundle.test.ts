import { isInApp } from "./appBundle";

describe("isInApp()", () => {
  it("tells the app's binary and its embedded frameworks from iOS", () => {
    // MastgSDK is the framework of the iOS target app.
    const inApp = [Process.mainModule, Process.getModuleByName("MastgSDK"), Process.getModuleByName("Foundation")].map(({ base }) => isInApp(base));

    expect(inApp).toEqual([true, true, false]);
  });
});
