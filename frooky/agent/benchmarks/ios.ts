import ObjC from "frida-objc-bridge";
import Swift, { SwiftValue } from "frida-swift-bridge";
import { Metadata, metadataFor, ValueInstance } from "frida-swift-bridge/abi";
import { iosPlatform } from "../src/ios/platform";
import { instanceFromJSNoJit } from "../src/ios/swift/decoders/swiftBridging";
import { InputSettings } from "../src/shared/inputParsing/inputSettings";
import { BenchmarkCase, createBenchmarkExports, PrepareCalls, runOnNewThread, StressCase } from "./harness";
import { callThroughLfind, MANY_MODULES, MATCHING, NEGATED, nativeCases, NOT_MATCHING } from "./nativeCases";

// Returns its argument, in the iOS target app (tests/target-apps/ios/value-passing).
const PASS_INT = "$s10MASTestApp15MastgAbiCatalogO7passIntyS2iFZ";

function nativeTarget(): { module: Module; address: NativePointer } {
  for (const module of Process.enumerateModules().filter(({ name }) => name.startsWith("MASTestApp"))) {
    const symbol = module.enumerateSymbols().find(({ name, address }) => name === PASS_INT && !address.isNull());
    if (symbol) return { module, address: symbol.address };
  }
  throw new Error(`${PASS_INT} isn't in the app: build and install the target app value-passing`);
}

const OBJC_CALLING_MODULE = "CoreFoundation";

const msgSend = Module.getGlobalExportByName("objc_msgSend");
const performOnAll = new NativeFunction(msgSend, "void", ["pointer", "pointer", "pointer", "pointer"]);
const arrayWithObjects = new NativeFunction(msgSend, "pointer", ["pointer", "pointer", "pointer", "size_t"]);
const poolPush = new NativeFunction(Module.getGlobalExportByName("objc_autoreleasePoolPush"), "pointer", []);
const poolPop = new NativeFunction(Module.getGlobalExportByName("objc_autoreleasePoolPop"), "void", ["pointer"]);

// -[NSArray makeObjectsPerformSelector:withObject:] calls the method once per element.
function performSelector(selector: string, argument: NativePointer): PrepareCalls {
  const receiver = ObjC.classes.MastgObjcTest.new();
  return (count) => {
    const elements = Memory.alloc(count * Process.pointerSize);
    for (let i = 0; i < count; i++) elements.add(i * Process.pointerSize).writePointer(receiver.handle);
    const array = new ObjC.Object(arrayWithObjects(ObjC.classes.NSArray.handle, ObjC.selector("arrayWithObjects:count:"), elements, count)).retain();
    const [perform, performed] = [ObjC.selector("makeObjectsPerformSelector:withObject:"), ObjC.selector(selector)];
    return {
      call() {
        const pool = poolPush();
        performOnAll(array.handle, perform, performed, argument);
        poolPop(pool);
      },
      dispose: () => array.release(),
    };
  };
}

function objcCases(): BenchmarkCase[] {
  const prepareCalls = performSelector("receiveInt:", NULL);
  const { NSArray, NSNumber, NSString, NSURL } = ObjC.classes;
  const string = NSString.stringWithString_("frooky-secret-42").retain();
  const objects: [type: string, method: string, object: ObjC.Object][] = [
    ["NSString", "receiveString:", string],
    ["NSData", "receiveData:", string.dataUsingEncoding_(4)],
    ["NSNumber", "receiveNumber:", NSNumber.numberWithInteger_(42)],
    ["NSURL", "receiveURL:", NSURL.URLWithString_(NSString.stringWithString_("https://example.com/login"))],
    ["NSArray", "receiveArray:", NSArray.arrayWithObject_(string).arrayByAddingObject_(string)],
  ];
  const hook = (settings: InputSettings = {}, method = "-receiveInt:", declaration: object = {}) => ({
    config: { hookCollections: [{ objcClass: "MastgObjcTest", hooks: [{ method, settings, ...declaration }] }] },
  });
  const otherInt = { params: [["NSInteger", "value", { argFilter: { equals: 1 } }]] };
  const matching = { callerFilter: { equals: OBJC_CALLING_MODULE } };
  const notMatching = { callerFilter: { equals: "libobjc.A.dylib" } };
  return (
    [
      { name: "not hooked", calls: "notHooked", prepareCalls },
      { name: "hook with an int", calls: "recorded", prepareCalls, ...hook() },
      ...objects.map(([type, method, object]) => ({
        name: `hook with an ${type}`,
        calls: "recorded",
        prepareCalls: performSelector(method, object.retain().handle),
        ...hook({}, `-${method}`),
      })),
      { name: "hook with an int, nativeStackTrace", calls: "recorded", prepareCalls, ...hook({ nativeStackTrace: true }) },
      { name: "argFilter drops", calls: "dropped", prepareCalls, ...hook({}, "-receiveInt:", otherInt) },
      {
        name: "argFilter drops, nativeStackTrace",
        calls: "dropped",
        prepareCalls,
        ...hook({ nativeStackTrace: true }, "-receiveInt:", otherInt),
      },
      { name: "callerFilter matches", calls: "recorded", prepareCalls, ...hook(matching) },
      { name: "callerFilter drops", calls: "dropped", prepareCalls, ...hook(notMatching) },
      { name: "callerFilter drops, not", calls: "dropped", prepareCalls, ...hook({ callerFilter: { not: matching.callerFilter } }) },
      {
        name: "callerFilter drops, all other modules",
        calls: "dropped",
        prepareCalls,
        ...hook({ callerFilter: { matches: "^(?!CoreFoundation$)" } }),
      },
    ] as BenchmarkCase[]
  ).map((benchmarkCase) => ({ ...benchmarkCase, name: `objc: ${benchmarkCase.name}`, runOnThread: runOnNewThread }));
}

function swiftCases(target: NativePointer): BenchmarkCase[] {
  const prepareCalls = callThroughLfind(target);
  const hook = (settings: InputSettings = {}, declaration: object = {}) => ({
    prepareCalls,
    config: { hookCollections: [{ swiftEnum: "MASTestApp.MastgAbiCatalog", hooks: [{ method: "passInt(_:)", settings, ...declaration }] }] },
  });
  const otherInt = { params: [["Int", "value", { argFilter: { equals: 1 } }]] };
  return (
    [
      { name: "hook with an Int", calls: "recorded", ...hook() },
      { name: "hook with an Int, nativeStackTrace", calls: "recorded", ...hook({ nativeStackTrace: true }) },
      { name: "argFilter drops", calls: "dropped", ...hook({}, otherInt) },
      { name: "argFilter drops, nativeStackTrace", calls: "dropped", ...hook({ nativeStackTrace: true }, otherInt) },
      { name: "callerFilter matches", calls: "recorded", ...hook(MATCHING) },
      { name: "callerFilter drops", calls: "dropped", ...hook(NOT_MATCHING) },
      { name: "callerFilter drops, not", calls: "dropped", ...hook(NEGATED) },
      { name: "callerFilter drops, all other modules", calls: "dropped", ...hook(MANY_MODULES) },
    ] as BenchmarkCase[]
  ).map((benchmarkCase) => ({ ...benchmarkCase, name: `swift: ${benchmarkCase.name}`, runOnThread: runOnNewThread }));
}

type Words = [NativePointer, NativePointer];

// Calls the target with the same two words each time.
function callThroughCFArray(target: NativePointer, words: () => Words): PrepareCalls {
  const coreFoundation = (name: string, returnType: NativeFunctionReturnType, ...args: NativeFunctionArgumentType[]) =>
    new NativeFunction(Module.getGlobalExportByName(name), returnType, args as any);
  const createArray = coreFoundation("CFArrayCreate", "pointer", "pointer", "pointer", "long", "pointer");
  const applyFunction = coreFoundation("CFArrayApplyFunction", "void", "pointer", ["long", "long"] as any, "pointer", "pointer");
  return (count) => {
    const [first, second] = words();
    const values = Memory.alloc(count * Process.pointerSize);
    for (let i = 0; i < count; i++) values.add(i * Process.pointerSize).writePointer(first);
    const array = (createArray as any)(NULL, values, count, NULL) as NativePointer;
    return { call: () => (applyFunction as any)(array, [0, count], target, second) };
  };
}

function dataWords(length: number): Words {
  const fromNSData = new NativeFunction(
    Module.getGlobalExportByName("$s10Foundation4DataV36_unconditionallyBridgeFromObjectiveCyACSo6NSDataCSgFZ"),
    ["pointer", "pointer"],
    ["pointer"],
  );
  const bytes = ObjC.classes.NSData.dataWithBytes_length_(Memory.allocUtf8String("x".repeat(length)), length).retain();
  return fromNSData(bytes.handle) as Words;
}

// A value releases what it refers to, e.g. the text of a string, when its wrapper is collected.
const retainedValues: ValueInstance[] = [];

function swiftWords(metadata: Metadata | null, value: SwiftValue): Words {
  const instance = instanceFromJSNoJit(metadata!, value);
  retainedValues.push(instance);
  const { handle } = instance;
  return [handle.readPointer(), metadata!.valueWitnesses.size > 8 ? handle.add(8).readPointer() : NULL];
}

function swiftValueCases(module: Module): BenchmarkCase[] {
  const [string, int, int8] = ["Swift.String", "Swift.Int", "Swift.Int8"].map((name) => metadataFor(name)!);
  const array = (element: Metadata) => metadataFor("Swift.Array", [element]);
  const optional = (wrapped: Metadata) => metadataFor("Swift.Optional", [wrapped]);
  const values: [label: string, kind: string, type: string, method: string, words: () => Words][] = [
    ["a String", "swiftEnum", "MastgAbiCatalog", "passString", () => swiftWords(string, "frooky-secret-42")],
    ["an Int?", "swiftEnum", "MastgAbiCatalog", "passOptionalInt", () => swiftWords(optional(int), { some: 42 })],
    ["a String?", "swiftEnum", "MastgAbiCatalog", "passOptionalString", () => swiftWords(optional(string), { some: "frooky-secret-42" })],
    ["a Data of 16 bytes", "swiftEnum", "MastgAbiCatalog", "passData", () => dataWords(16)],
    ["a Data of 1000 bytes", "swiftEnum", "MastgAbiCatalog", "passData", () => dataWords(1000)],
    ["a [String] of 2", "swiftEnum", "MastgAbiCatalog", "passStringArray", () => swiftWords(array(string), ["frooky", "secret"])],
    ["an [Int8] of 16", "swiftStruct", "MastgTest", "passInt8Array", () => swiftWords(array(int8), Array(16).fill(42))],
  ];
  const symbols = module.enumerateSymbols().filter(({ name, address }) => name.includes("pass") && !address.isNull());
  return values.map(([label, kind, type, method, words]) => {
    const target = symbols.find(({ name }) => Swift.demangle(name)?.startsWith(`static MASTestApp.${type}.${method}(`));
    if (!target) throw new Error(`no symbol of ${type}.${method}`);
    return {
      name: `swift: hook with ${label}`,
      calls: "recorded",
      prepareCalls: callThroughCFArray(target.address, words),
      runOnThread: runOnNewThread,
      config: { hookCollections: [{ [kind]: `MASTestApp.${type}`, hooks: [{ method }] }] },
    } as unknown as BenchmarkCase;
  });
}

// Each `call...` function of the app makes a value and passes it to its `pass...` function, so the times include both.
const PASSED_VALUES: [label: string, method: string, caller?: string][] = [
  ["a Character", "passCharacter"],
  ["an [Int] of 2", "passArray"],
  ["a Set<Int> of 2", "passSet"],
  ["an [Int: Int] of 1", "passDictionary"],
  ["a URL", "passURL", "callPassURL"],
  ["a Date", "passDate", "callPassDate"],
  ["an enum case", "passColor"],
  ["an enum case with two Ints", "passPayload", "callPayloadPair"],
  ["a tuple", "passTuple"],
  ["a struct of 4 Ints", "passFourInts"],
  ["a class instance", "passBox"],
];

function passedValueCases(module: Module): BenchmarkCase[] {
  const symbols = module.enumerateSymbols().filter(({ name, address }) => name.includes("MastgAbiCatalogO") && !address.isNull());
  return PASSED_VALUES.map(([label, method, caller = method.replace("pass", "call")]) => {
    const symbol = symbols.find(({ name }) => Swift.demangle(name) === `static MASTestApp.MastgAbiCatalog.${caller}() -> Swift.Int`);
    if (!symbol) throw new Error(`no symbol of ${caller}`);
    const pass = new NativeFunction(symbol.address, "int64", []);
    return {
      name: `swift: hook with ${label}`,
      calls: "recorded",
      prepareCalls: (count) => ({
        call() {
          for (let i = 0; i < count; i++) pass();
        },
      }),
      runOnThread: runOnNewThread,
      config: { hookCollections: [{ swiftEnum: "MASTestApp.MastgAbiCatalog", hooks: [{ method }] }] },
    };
  });
}

const stressCases = (): StressCase[] => [
  {
    name: "objc: argFilter keeps the calls of the test, nativeStackTrace",
    prepareCalls: performSelector("receiveInt:", ptr(4321)),
    eventsPerCall: 1,
    config: {
      settings: { nativeStackTrace: true },
      hookCollections: [
        {
          objcClass: "MastgObjcTest",
          hooks: [
            { method: "-receiveInt:", params: [["NSInteger", "value", { argFilter: { equals: 4321 } }]] },
            { method: "-receiveInt:", params: [["NSInteger", "value", { argFilter: { equals: 1 } }]] },
          ],
        },
      ],
    },
  },
  {
    name: "objc and swift: patterns for NSURL, the app's test class and Swift type",
    prepareCalls: performSelector("receiveInt:", NULL),
    eventsPerCall: 1,
    ownEvent: /receiveInt:/,
    hooksMayWait: true,
    config: {
      hookCollections: [
        { objcClass: "NSURL", hooks: ["-*"] },
        { objcClass: "MastgObjcTest", hooks: ["-*"] },
        { swiftEnum: "MASTestApp.MastgAbiCatalog", hooks: ["pass*"] },
      ],
    },
  },
];

rpc.exports = createBenchmarkExports(
  iosPlatform,
  () => {
    const { module, address } = nativeTarget();
    return [...nativeCases(module, address), ...objcCases(), ...swiftCases(address), ...swiftValueCases(module), ...passedValueCases(module)];
  },
  stressCases,
);
