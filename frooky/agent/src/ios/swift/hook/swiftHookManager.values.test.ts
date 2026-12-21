import Swift from "frida-swift-bridge";
import { DEFAULT_DECODER_SETTINGS } from "../../../shared/defaultValues";
import { normalizeInputSwiftParams } from "../../../shared/inputParsing/inputSwiftHookCollection";
import { untilHooked } from "../../../shared/testSupport";
import { decodeSwiftValue } from "../decoders/swiftDecoders";
import { attachToPlainFunction } from "../swiftBridgeWorkarounds";
import {
  TARGET_APP,
  STRUCT,
  CHECKSUM,
  CATALOG,
  CATALOG_INT_1,
  CATALOG_INTS,
  SWIFT_APIS,
  swiftHook,
  resolve,
  smallString,
  eventsOf,
  appCaller,
  eventsOfCallers,
  apiEvent,
  valuesOf,
  RECORD_TEST_TIMEOUT_MS,
} from "./swiftHookTestSupport";

describe("SwiftHookManager", () => {
  describe("events", () => {
    it("decodes the argument and return value of a struct's static method, without hashCode", async () => {
      const events = await eventsOf(swiftHook("struct", "MastgTest", "passInt32"), (address) =>
        new NativeFunction(address, "int", ["int"])(2147483647),
      );

      const event = events[0];
      expect([event.swiftType, event.swiftKind, event.method, event.methodType]).toEqual([STRUCT, "struct", "passInt32(_:)", "static"]);
      expect(String(event.symbol)).toMatch(/^\$s10MASTestApp9MastgTestV9passInt32/);
      expect(event.argsIn!.map((arg) => [arg.type, arg.value])).toEqual([["Swift.Int32", 2147483647]]);
      expect(event.returnValue!.value).toBe(2147483647);
      expect(event.hashCode).toBeUndefined();
    });

    it("decodes a Swift.String and a Swift.Character argument and return value", async () => {
      const strings = await eventsOf(swiftHook("struct", "MastgTest", "passString"), (address) =>
        new NativeFunction(address, ["uint64", "uint64"], ["uint64", "uint64"])(...smallString("Welcome OWASP")),
      );
      const chars = await eventsOfCallers(swiftHook("enum", CATALOG, "passCharacter"), ["callCharacter"]);

      expect(strings[0].argsIn!.map((arg) => [arg.type, arg.value])).toEqual([["Swift.String", "Welcome OWASP"]]);
      expect(strings[0].returnValue!.value).toBe("Welcome OWASP");
      expect(chars[0].argsIn).toEqual([{ type: "Swift.Character", value: "A" }]);
      expect(chars[0].returnValue).toEqual({ type: "Swift.Character", value: "A" });
    });

    it("decodes the argument and return value of a static method of a nested type", async () => {
      const events = await eventsOf(swiftHook("struct", "Legacy.Checksum", "of"), (address) =>
        new NativeFunction(address, "int64", ["uint64", "uint64"])(...smallString("frooky")),
      );

      const event = events[0];
      expect([event.swiftType, event.swiftKind, event.method, event.methodType]).toEqual([CHECKSUM, "struct", "of(_:)", "static"]);
      expect(event.argsIn!.map((arg) => [arg.type, arg.value])).toEqual([["Swift.String", "frooky"]]);
      expect(event.returnValue).toEqual({ type: "Swift.Int", value: "3028871706" });
    });

    it("decodes a Double and a Float, from the floating-point registers", async () => {
      const double = await eventsOf(swiftHook("struct", "MastgTest", "passDouble"), (address) =>
        new NativeFunction(address, "double", ["double"])(3.25),
      );
      const float = await eventsOf(swiftHook("struct", "MastgTest", "passFloat"), (address) => new NativeFunction(address, "float", ["float"])(2.5));

      expect([double[0].argsIn, double[0].returnValue]).toEqual([[{ type: "Swift.Double", value: 3.25 }], { type: "Swift.Double", value: 3.25 }]);
      expect([float[0].argsIn, float[0].returnValue]).toEqual([[{ type: "Swift.Float", value: 2.5 }], { type: "Swift.Float", value: 2.5 }]);
    });

    it(
      "decodes the Double of Foundation.Date.init(timeIntervalSinceNow:) and the Date it returns at x8",
      async () => {
        const call = await apiEvent(
          swiftHook("struct", "Foundation.Date", "init(timeIntervalSinceNow:)"),
          "callDate",
          (e) => e.argsIn?.[0]?.value === 60,
        );

        expect(call?.argsIn).toEqual([{ type: "Swift.Double", name: "timeIntervalSinceNow", value: 60 }]);
        expect(call?.returnValue?.type).toBe("Foundation.Date");
        const secondsAhead = (Date.parse(String(call?.returnValue?.value)) - Date.now()) / 1000;
        expect(secondsAhead > 30 && secondsAhead <= 60).toBe(true);
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it("decodes an Optional of a class instance as its reference, nil as null", async () => {
      const events = await eventsOf(swiftHook("enum", "MastgAbiCatalog", "passOptionalBox"), (address) =>
        new NativeFunction(address, "pointer", ["pointer"])(NULL),
      );

      expect([events[0].argsIn, events[0].returnValue]).toEqual([
        [{ type: "Swift.Optional<MASTestApp.MastgBox>", value: null }],
        { type: "Swift.Optional<MASTestApp.MastgBox>", value: null },
      ]);
    });

    it("decodes a struct split into a d and an x register as an object of its fields", async () => {
      const events = await eventsOfCallers(swiftHook("enum", SWIFT_APIS, "passMixed"), ["callPassMixed"], SWIFT_APIS);

      expect(valuesOf(events)).toEqual([[[{ ratio: 0.5, count: "8" }], { ratio: 0.5, count: "8" }]]);
      expect(events[0].argsIn![0].type).toBe(`${TARGET_APP}.MastgMixed`);
    });

    it("decodes a struct of two Int32, merged into one x register", async () => {
      const events = await eventsOfCallers(swiftHook("enum", CATALOG, "passPair32"), ["callPair32"]);

      expect(valuesOf(events)).toEqual([[[{ a: -3, b: 7 }], { a: -3, b: 7 }]]);
    });

    it("decodes a struct of a Bool and an Int8, merged into one x register, and a Float in an s register", async () => {
      const events = await eventsOfCallers(swiftHook("enum", CATALOG, "passFlags"), ["callFlags"]);

      expect(valuesOf(events)).toEqual([[[{ on: true, level: -2, ratio: 2.5 }], { on: true, level: -2, ratio: 2.5 }]]);
    });

    it("decodes a struct in a struct", async () => {
      const value = { mixed: { ratio: 1.5, count: CATALOG_INT_1 }, name: "frooky" };

      const events = await eventsOfCallers(swiftHook("enum", CATALOG, "passLabeled"), ["callLabeled"]);

      expect(valuesOf(events)).toEqual([[[value], value]]);
    });

    it("decodes a struct of more than 4 parts, passed by address and returned at the address x8 held", async () => {
      const value = Object.fromEntries(["a", "b", "c", "d", "e"].map((field, i) => [field, CATALOG_INTS[i]]));

      const events = await eventsOfCallers(swiftHook("enum", CATALOG, "passFiveInts"), ["callFiveInts"]);

      expect(valuesOf(events)).toEqual([[[value], value]]);
    });

    it("decodes a tuple as an array", async () => {
      const events = await eventsOfCallers(swiftHook("enum", CATALOG, "passTuple"), ["callTuple"]);

      expect(valuesOf(events)).toEqual([[[[CATALOG_INT_1, 1.5]], [CATALOG_INT_1, 1.5]]]);
    });

    it("decodes Optionals of numbers with a tag after the value, as their value or null", async () => {
      const int = await eventsOfCallers(swiftHook("enum", CATALOG, "passOptionalInt"), ["callOptionalInt", "callOptionalIntNone"]);
      const int32 = await eventsOfCallers(swiftHook("enum", CATALOG, "passOptionalInt32"), ["callOptionalInt32", "callOptionalInt32None"]);
      const double = await eventsOfCallers(swiftHook("enum", CATALOG, "passOptionalDouble"), ["callOptionalDouble", "callOptionalDoubleNone"]);

      expect([valuesOf(int), valuesOf(int32), valuesOf(double)]).toEqual([
        [
          [[CATALOG_INT_1], CATALOG_INT_1],
          [[null], null],
        ],
        [
          [[-3], -3],
          [[null], null],
        ],
        [
          [[1.5], 1.5],
          [[null], null],
        ],
      ]);
    });

    it("decodes Optionals whose nil is a bit pattern the value doesn't use: of a String, Data, an enum", async () => {
      const string = await eventsOfCallers(swiftHook("enum", CATALOG, "passOptionalString"), ["callOptionalString", "callOptionalStringNone"]);
      const data = await eventsOfCallers(swiftHook("enum", CATALOG, "passOptionalData"), ["callOptionalData", "callOptionalDataNone"]);
      const color = await eventsOfCallers(swiftHook("enum", CATALOG, "passOptionalColor"), ["callOptionalColor", "callOptionalColorNone"]);

      expect([valuesOf(string), valuesOf(data), valuesOf(color)]).toEqual([
        [
          [["frooky"], "frooky"],
          [[null], null],
        ],
        [
          [["frooky"], "frooky"],
          [[null], null],
        ],
        [
          [["blue"], "blue"],
          [[null], null],
        ],
      ]);
    });

    it("decodes an Optional of a struct, with a tag after the struct", async () => {
      const value = { ratio: 1.5, count: CATALOG_INT_1 };

      const events = await eventsOfCallers(swiftHook("enum", CATALOG, "passOptionalMixed"), ["callOptionalMixed", "callOptionalMixedNone"]);

      expect(valuesOf(events)).toEqual([
        [[value], value],
        [[null], null],
      ]);
    });

    it("decodes an enum as the name of its case, with its payload", async () => {
      const color = await eventsOfCallers(swiftHook("enum", CATALOG, "passColor"), ["callColor"]);
      const payload = await eventsOfCallers(swiftHook("enum", CATALOG, "passPayload"), ["callPayloadRatio", "callPayloadPair"]);

      expect([valuesOf(color), valuesOf(payload)]).toEqual([
        [[["blue"], "blue"]],
        [
          [[{ ratio: 1.5 }], { ratio: 1.5 }],
          [[{ pair: CATALOG_INTS.slice(0, 2) }], { pair: CATALOG_INTS.slice(0, 2) }],
        ],
      ]);
    });

    it("decodes an Array, a Set, and a Dictionary", async () => {
      const strings = await eventsOfCallers(swiftHook("enum", CATALOG, "passStringArray"), ["callStringArray"]);
      const ints = await eventsOfCallers(swiftHook("enum", CATALOG, "passArray"), ["callArray"]);
      const setEvents = await eventsOfCallers(swiftHook("enum", CATALOG, "passSet"), ["callSet"]);
      const dictEvents = await eventsOfCallers(swiftHook("enum", CATALOG, "passDictionary"), ["callDictionary"]);

      expect([valuesOf(strings), valuesOf(ints)]).toEqual([
        [[[["a", "frooky"]], ["a", "frooky"]]],
        [[[CATALOG_INTS.slice(0, 2)], CATALOG_INTS.slice(0, 2)]],
      ]);
      expect((setEvents[0].argsIn![0].value as string[]).slice().sort()).toEqual(CATALOG_INTS.slice(0, 2));
      expect(dictEvents[0].argsIn![0].value).toEqual({ [CATALOG_INTS[0]]: CATALOG_INTS[1] });
    });

    it(
      "decodes integers of each width and sign, a Bool, a Double, a Float and a String",
      async () => {
        const values: [method: string, caller: string, value: unknown][] = [
          ["passInt", "callInt", CATALOG_INT_1],
          ["passInt8", "callInt8", -2],
          ["passInt16", "callInt16", -4],
          ["passInt32", "callInt32", -3],
          ["passInt64", "callInt64", CATALOG_INT_1],
          ["passUInt", "callUInt", "9946773765235542529"],
          ["passUInt8", "callUInt8", 250],
          ["passBool", "callBool", true],
          ["passDouble", "callDouble", 1.5],
          ["passFloat", "callFloat", 2.5],
          ["passString", "callString", "frooky"],
        ];

        const decoded: unknown[] = [];
        for (const [method, caller] of values) decoded.push(valuesOf(await eventsOfCallers(swiftHook("enum", CATALOG, method), [caller])));

        expect(decoded).toEqual(values.map(([, , value]) => [[[value], value]]));
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "decodes plain values of a function as through the bridge, and leaves the other functions to the bridge",
      async () => {
        if (Process.arch !== "arm64") return;
        const callersOf: Record<string, string[]> = {
          Payload: ["callPayloadRatio", "callPayloadPair"],
          Date: ["callPassDate"],
          URL: ["callPassURL"],
        };
        const plain = [
          ...["Int", "Int8", "Int16", "Int32", "Int64", "UInt", "UInt8", "Bool", "Double", "Float", "String"],
          ...["IntDoubleInt", "DoubleIntInt", "BoolStringDouble", "Data", "Array", "StringArray"],
          ...["OptionalInt", "OptionalInt32", "OptionalDouble", "OptionalString", "OptionalData", "OptionalBox"],
          ...["Character", "Color", "Tuple", "FourInts", "FiveInts", "Set", "Dictionary", "Box"],
          ...["Pair32", "Flags", "Labeled", "OptionalMixed", "OptionalColor", "Payload", "Date", "URL"],
        ];
        for (const name of plain) {
          const { address, signature } = (await resolve(swiftHook("enum", CATALOG, `pass${name}`))).hooks![0];
          const callers = callersOf[name] ?? (name.startsWith("Optional") ? [`call${name}`, `call${name}None`] : [`call${name}`]);
          for (const caller of callers) {
            const [call, ours, bridged] = [await appCaller("enum", CATALOG, caller), [] as unknown[], [] as unknown[]];
            const decoded = (value: unknown, type: string) => decodeSwiftValue(value, type, DEFAULT_DECODER_SETTINGS);
            const callbacksFor = (values: unknown[]) => ({
              onEnter: (args: unknown[]) => void values.push(args.map((arg, i) => decoded(arg, signature.argTypeNames[i]))),
              onLeave: (returnValue: unknown) => void values.push(decoded(returnValue, signature.retTypeName)),
            });
            const listeners = [
              attachToPlainFunction(address, signature, callbacksFor(ours)),
              Swift.Interceptor.attach(address, callbacksFor(bridged)),
            ];
            try {
              await untilHooked(call, () => ours.length > 0 && bridged.length > 0);
            } finally {
              for (const listener of listeners) listener?.detach();
            }
            expect([caller, ...ours.slice(-2)]).toEqual([caller, ...bridged.slice(-2)]);
          }
        }

        for (const name of ["Inout", "Async", "NineInts", "NineDoubles", "Generic"]) {
          const { address, signature } = (await resolve(swiftHook("enum", CATALOG, `pass${name}`))).hooks![0];
          expect([name, attachToPlainFunction(address, signature, {})]).toEqual([name, undefined]);
        }
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it("decodes a struct of four Ints, in four x registers", async () => {
      const value = Object.fromEntries(["a", "b", "c", "d"].map((field, i) => [field, CATALOG_INTS[i]]));

      const events = await eventsOfCallers(swiftHook("enum", CATALOG, "passFourInts"), ["callFourInts"]);

      expect(valuesOf(events)).toEqual([[[value], value]]);
    });

    it("decodes Ints, Doubles, a Bool and a String in each order, from the x and d registers they take", async () => {
      const intDoubleInt = await eventsOfCallers(swiftHook("enum", CATALOG, "passIntDoubleInt"), ["callIntDoubleInt"]);
      const doubleIntInt = await eventsOfCallers(swiftHook("enum", CATALOG, "passDoubleIntInt"), ["callDoubleIntInt"]);
      const boolStringDouble = await eventsOfCallers(swiftHook("enum", CATALOG, "passBoolStringDouble"), ["callBoolStringDouble"]);

      expect([valuesOf(intDoubleInt), valuesOf(doubleIntInt), valuesOf(boolStringDouble)]).toEqual([
        [[[CATALOG_INT_1, 1.5, CATALOG_INTS[1]], CATALOG_INTS[1]]],
        [[[1.5, CATALOG_INT_1, CATALOG_INTS[1]], CATALOG_INTS[1]]],
        [[[true, "frooky", 1.5], 1.5]],
      ]);
    });

    it("decodes a class instance as its reference", async () => {
      const events = await eventsOfCallers(swiftHook("enum", CATALOG, "passBox"), ["callBox"]);

      expect(events[0].argsIn![0].type).toBe(`${TARGET_APP}.MastgBox`);
      expect(String(events[0].argsIn![0].value)).toMatch(/^0x[0-9a-f]+$/);
      expect(events[0].returnValue?.value).toBe(events[0].argsIn![0].value);
    });

    it("decodes a closure as the address of its function, and the value it returns", async () => {
      const events = await eventsOfCallers(swiftHook("enum", CATALOG, "passClosure"), ["callClosure"]);

      expect(String(events[0].argsIn![0].value)).toMatch(/^0x[0-9a-f]+$/);
      expect(events[0].returnValue?.value).toBe("42");
    });

    it("decodes an inout argument the function doesn't change, on entry and on leave", async () => {
      const events = await eventsOfCallers(swiftHook("enum", CATALOG, "passInout"), ["callInout"]);

      expect([events[0].argsIn, events[0].argsOut, events[0].returnValue?.value]).toEqual([
        [{ type: "Swift.Int", value: CATALOG_INT_1 }],
        [{ type: "Swift.Int", value: CATALOG_INT_1 }],
        CATALOG_INT_1,
      ]);
    });

    it(
      "decodes the Arrays of MastgTest element by element, each by the size of its element type",
      async () => {
        const values: [method: string, caller: string, value: unknown][] = [
          ["passBoolArray", "callBoolArray", [true, false]],
          ["passInt8Array", "callInt8Array", [-2, 127]],
          ["passInt16Array", "callInt16Array", [-4, 32767]],
          ["passInt32Array", "callInt32Array", [-3, 2147483647]],
          ["passInt64Array", "callInt64Array", ["-1", "9223372036854775807"]],
          ["passFloatArray", "callFloatArray", [2.5, -0.5]],
          ["passDoubleArray", "callDoubleArray", [1.5, -2.25]],
          ["passCharArray", "callCharArray", ["x", "é"]],
          ["passList", "callList", ["a", "b", "c"]],
        ];

        const decoded: unknown[] = [];
        for (const [method, caller] of values) {
          decoded.push(valuesOf(await eventsOfCallers(swiftHook("struct", STRUCT, method), [caller], STRUCT, "struct")));
        }

        expect(decoded).toEqual(values.map(([, , value]) => [[[value], value]]));
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it(
      "decodes the Character, Dictionary, Set, enum, labeled tuple and Objective-C object of MastgTest",
      async () => {
        const char = await eventsOfCallers(swiftHook("struct", STRUCT, "passChar"), ["callChar"], STRUCT, "struct");
        const map = await eventsOfCallers(swiftHook("struct", STRUCT, "passMap"), ["callMap"], STRUCT, "struct");
        const set = await eventsOfCallers(swiftHook("struct", STRUCT, "passSet"), ["callSet"], STRUCT, "struct");
        const direction = await eventsOfCallers(swiftHook("struct", STRUCT, "passEnum"), ["callEnum"], STRUCT, "struct");
        const user = await eventsOfCallers(swiftHook("struct", STRUCT, "echoUser"), ["callEchoUser"], STRUCT, "struct");
        const decimal = await eventsOfCallers(swiftHook("struct", STRUCT, "passDecimalNumber"), ["callDecimalNumber"], STRUCT, "struct");

        expect([valuesOf(char), valuesOf(map), valuesOf(set), valuesOf(direction), valuesOf(user)]).toEqual([
          [[["é"], "é"]],
          [[[{ key: "value" }], { key: "value" }]],
          [[[["a"]], ["a"]]],
          [[["north"], "north"]],
          [[[{ name: "admin", isAdmin: true }], { name: "admin", isAdmin: true }]],
        ]);
        expect(direction[0].argsIn![0].type).toBe(`${STRUCT}.Direction`);
        expect([decimal[0].argsIn, decimal[0].returnValue]).toEqual([
          [{ type: "__C.NSDecimalNumber", value: { type: "NSDecimalNumber", value: "3.141592653589793238462643383" } }],
          { type: "__C.NSDecimalNumber", value: { type: "NSDecimalNumber", value: "3.141592653589793238462643383" } },
        ]);
      },
      RECORD_TEST_TIMEOUT_MS,
    );

    it("decodes generic functions, constrained generic parameters, and generic CryptoKit HMAC", async () => {
      const generic = await eventsOfCallers(swiftHook("enum", CATALOG, "passGeneric"), ["callGeneric"]);
      const hashable = await eventsOfCallers(swiftHook("enum", CATALOG, "passHashable"), ["callHashable"]);
      const dataProto = await eventsOfCallers(swiftHook("enum", CATALOG, "passDataProtocol"), ["callDataProtocol"]);
      const dataProtoAsHex = await eventsOfCallers(
        swiftHook("enum", CATALOG, "passDataProtocol", {
          params: normalizeInputSwiftParams([["Data", "plaintext"]], { ...DEFAULT_DECODER_SETTINGS, byteFormat: "hex" }),
          returns: { ...DEFAULT_DECODER_SETTINGS, byteFormat: "hex" },
        }),
        ["callDataProtocol"],
      );
      const hmac = await apiEvent(
        swiftHook("struct", "CryptoKit.HMAC", "authenticationCode(for:using:)"),
        "callHMAC",
        (e) => e.argsIn?.[0]?.value === "frooky",
      );

      expect([valuesOf(generic), valuesOf(hashable), valuesOf(dataProto), valuesOf(dataProtoAsHex)]).toEqual([
        [[[CATALOG_INT_1], CATALOG_INT_1]],
        [[[CATALOG_INT_1], CATALOG_INT_1]],
        [[["frooky"], "frooky"]],
        [[["0x66726f6f6b79"], "0x66726f6f6b79"]],
      ]);
      expect(generic[0].argsIn).toEqual([{ type: "Swift.Int", value: CATALOG_INT_1 }]);
      expect(dataProtoAsHex[0].argsIn).toEqual([{ type: "Foundation.Data", name: "plaintext", value: "0x66726f6f6b79" }]);
      expect(dataProtoAsHex[0].returnValue).toEqual({ type: "Foundation.Data", value: "0x66726f6f6b79" });
      expect([hmac?.swiftType, hmac?.argsIn?.[0], hmac?.returnValue?.type, typeof hmac?.returnValue?.value]).toEqual([
        "CryptoKit.HMAC<CryptoKit.SHA256>",
        { type: "Foundation.Data", name: "for", value: "frooky" },
        "CryptoKit.HashedAuthenticationCode<CryptoKit.SHA256>",
        "object",
      ]);
    });

    it("decodes opaque and class-only existentials", async () => {
      const shape = await eventsOfCallers(swiftHook("enum", CATALOG, "passExistential"), ["callExistential"]);
      const named = await eventsOfCallers(swiftHook("enum", CATALOG, "passClassExistential"), ["callClassExistential"]);

      expect(valuesOf(shape)).toEqual([[[{ side: CATALOG_INT_1 }], { side: CATALOG_INT_1 }]]);
      expect(String(named[0].argsIn![0].value)).toMatch(/^0x[0-9a-f]+$/);
      expect(named[0].returnValue?.value).toBe(named[0].argsIn![0].value);
    });

    it("decodes arguments passed on the stack and aggregates straddling x7 and sp", async () => {
      const nineInts = await eventsOfCallers(swiftHook("enum", CATALOG, "passNineInts"), ["callNineInts"]);
      const nineDoubles = await eventsOfCallers(swiftHook("enum", CATALOG, "passNineDoubles"), ["callNineDoubles"]);
      const straddling = await eventsOfCallers(swiftHook("enum", CATALOG, "passSevenIntsAndPair"), ["callSevenIntsAndPair"]);

      expect(valuesOf(nineInts)).toEqual([[CATALOG_INTS, CATALOG_INTS[8]]]);
      expect(valuesOf(nineDoubles)).toEqual([[[1.5, 2.5, 3.5, 4.5, 5.5, 6.5, 7.5, 8.5, 9.5], 9.5]]);
      expect(valuesOf(straddling)).toEqual([[[...CATALOG_INTS.slice(0, 7), { a: CATALOG_INTS[7], b: CATALOG_INTS[8] }], CATALOG_INTS[8]]]);
    });

    it("decodes an inout argument on entry and on leave", async () => {
      const events = await eventsOfCallers(swiftHook("enum", CATALOG, "passInoutIncrement"), ["callInoutIncrement"]);

      expect([events[0].argsIn, events[0].argsOut]).toEqual([
        [{ type: "Swift.Int", value: CATALOG_INT_1 }],
        [{ type: "Swift.Int", value: CATALOG_INTS[1] }],
      ]);
    });

    it("decodes an inout argument on entry and on leave also when its param is declared", async () => {
      const params = normalizeInputSwiftParams([["inout Int", "counter"]], DEFAULT_DECODER_SETTINGS);

      const events = await eventsOfCallers(swiftHook("enum", CATALOG, "passInoutIncrement", { params }), ["callInoutIncrement"]);

      expect([events[0].argsIn, events[0].argsOut]).toEqual([
        [{ type: "Swift.Int", name: "counter", value: CATALOG_INT_1 }],
        [{ type: "Swift.Int", name: "counter", value: CATALOG_INTS[1] }],
      ]);
    });
  });
});
