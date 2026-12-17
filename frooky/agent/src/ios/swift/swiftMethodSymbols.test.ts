import { typeSymbolFilter } from "./swiftMethodSymbols";

describe("typeSymbolFilter()", () => {
  it("matches length-prefixed and word-substituted type identifiers", () => {
    const analytics = typeSymbolFilter("MastgSDK.MastgAnalytics", "MastgAnalytics");
    const vault = typeSymbolFilter("MastgSDK.MastgTokenVault", "MastgTokenVault");
    const app = typeSymbolFilter("MASTestApp.MASTestAppApp", "MASTestAppApp");

    expect(analytics("$s8MastgSDK14MastgAnalyticsC5trackyyF")).toBe(true);
    expect(analytics("_$s8MastgSDK0A9AnalyticsC5track5event10propertiesSbSS_SDyS2SGtF")).toBe(true);
    expect(analytics("_$s8MastgSDK0A10TokenVaultO5store5token7accountS2S_SStFZ")).toBe(false);
    expect(vault("_$s8MastgSDK0A10TokenVaultO5store5token7accountS2S_SStFZ")).toBe(true);
    expect(app("_$s10MASTestApp0abB0V5$mainyyFZ")).toBe(true);
  });

  it("splits digit boundaries and rejects non-Swift symbols", () => {
    const client = typeSymbolFilter("WebSDK.Web3Client", "Web3Client");

    expect(client("$s6WebSDK0A73ClientC4sendyyF")).toBe(true);
    expect(client("_CC_SHA256")).toBe(false);
    expect(client("-[MastgObjcTest receiveString:]")).toBe(false);
  });

  it("allows standard-library S-prefixed substitutions only for Swift and _Concurrency types", () => {
    const swiftString = typeSymbolFilter("Swift.String", "String");
    const concurrencyTask = typeSymbolFilter("_Concurrency.Task", "Task");
    const appString = typeSymbolFilter("MyApp.String", "String");

    expect(swiftString("_$sSS10lowercasedSSyF")).toBe(true);
    expect(concurrencyTask("$sScT6cancelyyF")).toBe(true);
    expect(appString("_$sSS10lowercasedSSyF")).toBe(false);
  });
});
