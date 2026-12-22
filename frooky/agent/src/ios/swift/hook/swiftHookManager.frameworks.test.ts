import { DEFAULT_DECODER_SETTINGS } from "../../../shared/defaultValues";
import { normalizeInputSwiftParams } from "../../../shared/inputParsing/inputSwiftHookCollection";
import type { SwiftHookEvent } from "./swiftHookEvent";
import { CATALOG, swiftHook, eventsOfCallers, eventsOfApi, apiEvent, firstArg, valuesOf, RECORD_TEST_TIMEOUT_MS } from "./swiftHookTestSupport";

describe("SwiftHookManager", () => {
  describe("events", () => {
    it("decodes Foundation's Data as text when printable, a Date as ISO 8601 and a URL, passed by address, as its absolute string", async () => {
      const data = await eventsOfCallers(swiftHook("enum", CATALOG, "passData"), ["callData"]);
      const date = await eventsOfCallers(swiftHook("enum", CATALOG, "passDate"), ["callPassDate"]);
      const url = await eventsOfCallers(swiftHook("enum", CATALOG, "passURL"), ["callPassURL"]);

      expect([valuesOf(data), valuesOf(date), valuesOf(url)]).toEqual([
        [[["frooky"], "frooky"]],
        [[["2001-01-01T00:00:01.500Z"], "2001-01-01T00:00:01.500Z"]],
        [[["https://mas.owasp.org/MASTG/"], "https://mas.owasp.org/MASTG/"]],
      ]);
    });

    it("decodes Foundation's Data with decoder: hex up to maxLength bytes", async () => {
      const returns = { ...DEFAULT_DECODER_SETTINGS, decoder: "hex" as const, maxLength: 3 };
      const events = await eventsOfCallers(
        swiftHook("enum", CATALOG, "passData", { params: normalizeInputSwiftParams(["Data"], DEFAULT_DECODER_SETTINGS), returns }),
        ["callData"],
      );

      expect(events[0].returnValue).toEqual({ type: "Foundation.Data", value: "0x66726f..." });
    });

    it(
      "decodes the Optional<URL> Foundation.URL.init(string:) returns at x8",
      async () => {
        const events = await eventsOfApi(
          swiftHook("struct", "Foundation.URL", "init(string:)"),
          "callURL",
          (event) => event.argsIn![0].value === "https://mas.owasp.org/?token=abc",
        );

        expect(events.map((event) => [event.argsIn![0].value, event.returnValue?.value])).toContainEqual([
          "https://mas.owasp.org/?token=abc",
          "https://mas.owasp.org/?token=abc",
        ]);
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "decodes the URL and the options of Foundation.Data.write(to:options:)",
      async () => {
        const isWrite = (event: SwiftHookEvent) => String(event.argsIn![0].value).endsWith("/frooky-swift.txt");
        const events = await eventsOfApi(swiftHook("struct", "Foundation.Data", "write(to:options:)"), "callDataWrite", isWrite);

        const written = events.find(isWrite);
        expect(written?.argsIn!.map((arg) => [arg.name, arg.type])).toEqual([
          ["to", "Foundation.URL"],
          ["options", "__C.NSDataWritingOptions"],
        ]);
        expect([String(written?.argsIn![0].value).startsWith("file:///"), written?.argsIn![1].value]).toEqual([true, "0"]);
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "decodes the parts of an API request: URLComponents, URLQueryItem, URLRequest and the header set on it",
      async () => {
        const components = await apiEvent(
          swiftHook("struct", "Foundation.URLComponents", "init(string:)"),
          "callURLRequest",
          (event) => firstArg(event) === "https://mas.owasp.org/api",
        );
        const item = await apiEvent(
          swiftHook("struct", "Foundation.URLQueryItem", "init(name:value:)"),
          "callURLRequest",
          (event) => firstArg(event) === "api_key",
        );
        const request = await apiEvent(
          swiftHook("struct", "Foundation.URLRequest", "init(url:cachePolicy:timeoutInterval:)"),
          "callURLRequest",
          (event) => String(firstArg(event)).startsWith("https://mas.owasp.org/api?"),
        );
        const header = await apiEvent(swiftHook("struct", "Foundation.URLRequest", "setValue(_:forHTTPHeaderField:)"), "callURLRequest", (event) =>
          String(firstArg(event)).startsWith("Bearer "),
        );

        expect([components?.argsIn, components?.returnValue?.type]).toEqual([
          [{ type: "Swift.String", name: "string", value: "https://mas.owasp.org/api" }],
          "Swift.Optional<Foundation.URLComponents>",
        ]);
        expect(String(components?.returnValue?.value)).toMatch(/mas\.owasp\.org/);
        expect(item?.argsIn?.map((arg) => arg.value)).toEqual(["api_key", "s3cr3t"]);
        expect(String(item?.returnValue?.value)).toMatch(/s3cr3t/);
        expect(request?.argsIn?.map((arg) => [arg.name, arg.value])).toEqual([
          ["url", "https://mas.owasp.org/api?api_key=s3cr3t"],
          ["cachePolicy", "1"],
          ["timeoutInterval", 30],
        ]);
        expect(String(request?.returnValue?.value)).toMatch(/api_key=s3cr3t/);
        expect(valuesOf(header ? [header] : [])).toEqual([[["Bearer frooky-token", "Authorization"], undefined]]);
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "decodes the path Foundation.URL.appendingPathComponent(_:) gets and the URL it returns at x8",
      async () => {
        const event = await apiEvent(
          swiftHook("struct", "Foundation.URL", "appendingPathComponent(_:)"),
          "callAppendPath",
          (e) => firstArg(e) === "frooky-secret.key",
        );

        expect(String(event?.returnValue?.value)).toMatch(/^file:\/\/\/.*\/frooky-secret\.key$/);
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "decodes the file Foundation.Data.init(contentsOf:options:) reads and its contents as text",
      async () => {
        const event = await apiEvent(swiftHook("struct", "Foundation.Data", "init(contentsOf:options:)"), "callReadFile", (e) =>
          String(firstArg(e)).endsWith("/frooky-read.txt"),
        );

        expect([event?.argsIn?.[1]?.value, event?.returnValue]).toEqual(["0", { type: "Foundation.Data", value: "frooky file" }]);
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "decodes the bytes Foundation.Data.init(base64Encoded:options:) decodes",
      async () => {
        const event = await apiEvent(
          swiftHook("struct", "Foundation.Data", "init(base64Encoded:options:)"),
          "callBase64",
          (e) => firstArg(e) === "ZnJvb2t5",
        );

        expect(event?.returnValue).toEqual({ type: "Swift.Optional<Foundation.Data>", value: "frooky" });
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    // Apple's frameworks have only the dispatch thunk's symbol (`...Tj`) for this method on a device, and both in the simulator.
    for (const method of ["encode(_:)", "$s10Foundation11JSONEncoderC6encodeyAA4DataVxKSERzlFTj"]) {
      it(
        `decodes the value Foundation.JSONEncoder encodes and the JSON it returns, hooked as ${method}`,
        async () => {
          const event = await apiEvent(
            swiftHook("class", "Foundation.JSONEncoder", method),
            "callJSONEncoder",
            (e) => e.returnValue?.value === '{"token":"frooky-token","user":"admin"}',
          );

          expect(firstArg(event!)).toEqual({ token: "frooky-token", user: "admin" });
        },
        RECORD_TEST_TIMEOUT_MS,
      );
    }

    it(
      "decodes the string Foundation.UUID.init(uuidString:) parses and the UUID it returns",
      async () => {
        const uuid = "E621E1F8-C36C-495A-93FC-0C247A3E6E5F";
        const event = await apiEvent(swiftHook("struct", "Foundation.UUID", "init(uuidString:)"), "callUUID", (e) => firstArg(e) === uuid);

        expect(event?.returnValue?.type).toBe("Swift.Optional<Foundation.UUID>");
        expect(JSON.stringify(event?.returnValue?.value)).toMatch(new RegExp(`${uuid}|230,33,225,248`, "i"));
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "decodes the plaintext CryptoKit's AES.GCM.open(_:using:) returns, its sealed box and key by address",
      async () => {
        const event = await apiEvent(
          swiftHook("enum", "CryptoKit.AES.GCM", "open(_:using:)"),
          "callAESGCMOpen",
          (e) => e.returnValue?.value === "frooky secret",
        );

        expect(event?.argsIn?.map((arg) => [arg.type, arg.name, typeof arg.value])).toEqual([
          ["CryptoKit.AES.GCM.SealedBox", undefined, "object"],
          ["CryptoKit.SymmetricKey", "using", "object"],
        ]);
        expect(event?.returnValue?.type).toBe("Foundation.Data");
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "decodes Foundation.Data and Optional<Foundation.Data> as UTF-8 text with decoder: string",
      async () => {
        const openEvent = await apiEvent(
          swiftHook("enum", "CryptoKit.AES.GCM", "open(_:using:)", {
            params: normalizeInputSwiftParams(["AES.GCM.SealedBox", "SymmetricKey"], DEFAULT_DECODER_SETTINGS),
            returns: { ...DEFAULT_DECODER_SETTINGS, decoder: "string" },
          }),
          "callAESGCMOpen",
          (e) => e.returnValue?.value === "frooky secret",
        );
        expect(openEvent?.returnValue).toEqual({ type: "Foundation.Data", value: "frooky secret" });

        const base64Event = await apiEvent(
          swiftHook("struct", "Foundation.Data", "init(base64Encoded:options:)", {
            params: normalizeInputSwiftParams(["String", "Data.Base64DecodingOptions"], DEFAULT_DECODER_SETTINGS),
            returns: { ...DEFAULT_DECODER_SETTINGS, decoder: "string" },
          }),
          "callBase64",
          (e) => firstArg(e) === "ZnJvb2t5",
        );
        expect(base64Event?.returnValue).toEqual({ type: "Swift.Optional<Foundation.Data>", value: "frooky" });
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "decodes Foundation.Calendar.date(byAdding:value:to:wrappingComponents:), whose types frooky knows from their metadata alone",
      async () => {
        const event = await apiEvent(
          swiftHook("struct", "Foundation.Calendar", "date(byAdding:value:to:wrappingComponents:)"),
          "callCalendarAdd",
          (e) => e.argsIn?.[1]?.value === "7" && e.argsIn?.[2]?.value === "2001-01-01T00:00:00.000Z",
        );

        expect(event?.argsIn?.map((arg) => [arg.type, arg.name, arg.value])).toEqual([
          ["Foundation.Calendar.Component", "byAdding", "day"],
          ["Swift.Int", "value", "7"],
          ["Foundation.Date", "to", "2001-01-01T00:00:00.000Z"],
          ["Swift.Bool", "wrappingComponents", false],
        ]);
        expect(event?.returnValue).toEqual({ type: "Swift.Optional<Foundation.Date>", value: "2001-01-08T00:00:00.000Z" });
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "decodes the Range<Int>, a @frozen struct of the standard library, Foundation.Calendar.range(of:in:for:) returns",
      async () => {
        const event = await apiEvent(
          swiftHook("struct", "Foundation.Calendar", "range(of:in:for:)"),
          "callCalendarRange",
          (e) => e.argsIn?.[2]?.value === "2001-01-01T00:00:00.000Z",
        );

        expect(event?.argsIn?.map((arg) => [arg.name, arg.value])).toEqual([
          ["of", "day"],
          ["in", "month"],
          ["for", "2001-01-01T00:00:00.000Z"],
        ]);
        expect(event?.returnValue).toEqual({ type: "Swift.Optional<Swift.Range<Swift.Int>>", value: { lowerBound: "1", upperBound: "32" } });
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "decodes Foundation.TimeZone.init(identifier:), its Optional<TimeZone> returned at x8 as the NSTimeZone it bridges to",
      async () => {
        const event = await apiEvent(
          swiftHook("struct", "Foundation.TimeZone", "init(identifier:)"),
          "callTimeZone",
          (e) => firstArg(e) === "Europe/Zurich",
        );

        expect(event?.returnValue?.type).toBe("Swift.Optional<Foundation.TimeZone>");
        expect(String(event?.returnValue?.value)).toMatch(/Europe\/Zurich/);
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "decodes the String Foundation.Data.base64EncodedString(options:) returns, its options imported from C",
      async () => {
        const event = await apiEvent(
          swiftHook("struct", "Foundation.Data", "base64EncodedString(options:)"),
          "callBase64Encode",
          (e) => e.returnValue?.value === "ZnJvb2t5IGtleQ==",
        );

        expect([event?.argsIn, event?.returnValue]).toEqual([
          [{ type: "__C.NSDataBase64EncodingOptions", name: "options", value: "33" }],
          { type: "Swift.String", value: "ZnJvb2t5IGtleQ==" },
        ]);
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "decodes embedded framework methods whose mangled type names use word substitutions",
      async () => {
        const initEvent = await apiEvent(
          swiftHook("class", "MastgSDK.MastgAnalytics", "init(apiKey:)"),
          "callAnalytics",
          (e) => firstArg(e) === "frooky-api-key",
        );
        const trackEvent = await apiEvent(
          swiftHook("class", "MastgSDK.MastgAnalytics", "track(event:properties:)"),
          "callAnalytics",
          (e) => firstArg(e) === "login",
        );
        const vaultEvent = await apiEvent(
          swiftHook("enum", "MastgSDK.MastgTokenVault", "store(token:account:)"),
          "callTokenVault",
          (e) => firstArg(e) === "frooky-token",
        );

        expect(initEvent?.argsIn).toEqual([{ type: "Swift.String", name: "apiKey", value: "frooky-api-key" }]);
        expect(String(initEvent?.returnValue?.value)).toMatch(/^0x[0-9a-f]+$/);
        expect(initEvent?.hashCode).toBe(trackEvent?.hashCode);
        expect([trackEvent?.argsIn, trackEvent?.returnValue]).toEqual([
          [
            { type: "Swift.String", name: "event", value: "login" },
            { type: "Swift.Dictionary<Swift.String, Swift.String>", name: "properties", value: { user: "admin" } },
          ],
          { type: "Swift.Bool", value: true },
        ]);
        expect([vaultEvent?.methodType, vaultEvent?.argsIn, vaultEvent?.returnValue]).toEqual([
          "static",
          [
            { type: "Swift.String", name: "token", value: "frooky-token" },
            { type: "Swift.String", name: "account", value: "admin" },
          ],
          { type: "Swift.String", value: "vault/admin/12" },
        ]);
      },
      RECORD_TEST_TIMEOUT_MS,
    );
  });
});
