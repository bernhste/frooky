import { clearSymbolCaches, findTypeMethods, typeSymbolFilter } from "./swiftMethodSymbols";

describe("typeSymbolFilter()", () => {
  it("matches length-prefixed and word-substituted type identifiers", () => {
    const analytics = typeSymbolFilter("MastgSDK.MastgAnalytics");
    const vault = typeSymbolFilter("MastgSDK.MastgTokenVault");
    const app = typeSymbolFilter("MASTestApp.MASTestAppApp");

    expect(analytics("$s8MastgSDK14MastgAnalyticsC5trackyyF")).toBe(true);
    expect(analytics("_$s8MastgSDK0A9AnalyticsC5track5event10propertiesSbSS_SDyS2SGtF")).toBe(true);
    expect(analytics("_$s8MastgSDK0A10TokenVaultO5store5token7accountS2S_SStFZ")).toBe(false);
    expect(vault("_$s8MastgSDK0A10TokenVaultO5store5token7accountS2S_SStFZ")).toBe(true);
    expect(app("_$s10MASTestApp0abB0V5$mainyyFZ")).toBe(true);
  });

  it("splits digit boundaries and rejects non-Swift symbols", () => {
    const client = typeSymbolFilter("WebSDK.Web3Client");

    expect(client("$s6WebSDK0A73ClientC4sendyyF")).toBe(true);
    expect(client("_CC_SHA256")).toBe(false);
    expect(client("-[MastgObjcTest receiveString:]")).toBe(false);
  });

  it("requires the names of the outer types of a nested type", () => {
    const value = typeSymbolFilter("Foundation.URL.Template.Value");

    expect(value("$s10Foundation3URLV8TemplateV5ValueV4textyAGSSFZ")).toBe(true);
    expect(value("$s10Foundation20PredicateExpressionsO5ValueV8evaluateyxAA0B8BindingsVKF")).toBe(false);
  });

  it("only looks for the last part of the name of a private type", () => {
    const hidden = typeSymbolFilter("MyApp.(Hidden in _1234).Token");

    expect(hidden("$s5MyApp6Hidden33_1234LLV5TokenV4loadyyF")).toBe(true);
    expect(hidden("$s5MyApp6Hidden33_1234LLV4loadyyF")).toBe(false);
  });

  it("allows standard-library S-prefixed substitutions only for Swift and _Concurrency types", () => {
    const swiftString = typeSymbolFilter("Swift.String");
    const concurrencyTask = typeSymbolFilter("_Concurrency.Task");
    const appString = typeSymbolFilter("MyApp.String");

    expect(swiftString("_$sSS10lowercasedSSyF")).toBe(true);
    expect(concurrencyTask("$sScT6cancelyyF")).toBe(true);
    expect(appString("_$sSS10lowercasedSSyF")).toBe(false);
  });
});

describe("findTypeMethods()", () => {
  afterEach(clearSymbolCaches);

  it("finds the same methods of nested types whichever type was looked up before", () => {
    const foundation = Process.getModuleByName("Foundation");
    const types = ["Foundation.URL.Template", "Foundation.URL", "Foundation.URL.FormatStyle", "Foundation.URLComponents"];
    const methodsOf = (type: string) =>
      findTypeMethods(foundation, type)
        .map(({ name, address }) => `${address} ${name}`)
        .sort();
    const alone = types.map((type) => {
      clearSymbolCaches();
      return methodsOf(type);
    });
    for (const methods of alone) expect(methods.length).toBeGreaterThan(0);

    clearSymbolCaches();
    expect(types.map(methodsOf)).toEqual(alone);
    clearSymbolCaches();
    expect([...types].reverse().map(methodsOf).reverse()).toEqual(alone);
  });
});
