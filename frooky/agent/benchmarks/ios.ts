import ObjC from "frida-objc-bridge";
import type { SwiftValue } from "frida-swift-bridge";
import Swift from "frida-swift-bridge";
import type { Metadata, ValueInstance } from "frida-swift-bridge/abi";
import { metadataFor } from "frida-swift-bridge/abi";
import { iosPlatform } from "../src/ios/platform";
import { instanceFromJSNoJit } from "../src/ios/swift/decoders/swiftBridging";
import { decoderFor, withSwiftValue } from "../src/ios/swift/decoders/swiftTestValues";
import type { InputSettings } from "../src/shared/inputParsing/inputSettings";
import type { BenchmarkCase, PrepareCalls, StressCase } from "./harness";
import { callFromDeepStack, createBenchmarkExports, endToEndCases, runOnNewThread } from "./harness";
import { callThroughLfind, MANY_MODULES, MATCHING, NEGATED, nativeCases, nativeRequestCases, NOT_MATCHING } from "./nativeCases";

// Returns its argument, in the iOS target app (tests/target-apps/ios/value-passing).
const PASS_INT = "$s10MASTestApp15MastgAbiCatalogO7passIntyS2iFZ";

// Works for 1 us, as the Swift method of the same cases does.
const RECEIVE_REQUEST = "receive_request";

function appFunction(symbolName: string): { module: Module; address: NativePointer } {
  for (const module of Process.enumerateModules().filter(({ name }) => name.startsWith("MASTestApp"))) {
    const symbol = module.enumerateSymbols().find(({ name, address }) => name === symbolName && !address.isNull());
    if (symbol) return { module, address: symbol.address };
  }
  throw new Error(`${symbolName} isn't in the app: build and install the target app value-passing`);
}

const OBJC_CALLING_MODULE = "CoreFoundation";

const msgSend = Module.getGlobalExportByName("objc_msgSend");
const performOnAll = new NativeFunction(msgSend, "void", ["pointer", "pointer", "pointer", "pointer"]);
const arrayWithObjects = new NativeFunction(msgSend, "pointer", ["pointer", "pointer", "pointer", "size_t"]);
const poolPush = new NativeFunction(Module.getGlobalExportByName("objc_autoreleasePoolPush"), "pointer", []);
const poolPop = new NativeFunction(Module.getGlobalExportByName("objc_autoreleasePoolPop"), "void", ["pointer"]);

const performSelector = (selector: string, argument: NativePointer): PrepareCalls =>
  callOnCopies(ObjC.classes.MastgObjcTest.new(), selector, argument);

// -[NSArray makeObjectsPerformSelector:withObject:] calls the method once per element.
function callOnCopies(receiver: ObjC.Object, selector: string, argument = NULL): PrepareCalls {
  return (count) => {
    const elements = Memory.alloc(Math.max(1, count) * Process.pointerSize);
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

const urlRequest = () => {
  const { NSString, NSURL, NSURLRequest } = ObjC.classes;
  return NSURLRequest.requestWithURL_(NSURL.URLWithString_(NSString.stringWithString_("https://example.com/login"))).retain();
};

function objcCases(): BenchmarkCase[] {
  const prepareCalls = performSelector("receiveInt:", NULL);
  const { NSArray, NSNumber, NSString, NSURL } = ObjC.classes;
  const string = NSString.stringWithString_("frooky-secret-42").retain();
  const { NSMutableArray, NSMutableDictionary } = ObjC.classes;
  const text = (i: number) => NSString.stringWithString_(`frooky-value-${i}`);
  const arrayOf = (size: number) => {
    const array = NSMutableArray.array();
    for (let i = 0; i < size; i++) array.addObject_(text(i));
    return array;
  };
  const dictionaryOf = (size: number, valueOf: (i: number) => ObjC.Object = text) => {
    const dictionary = NSMutableDictionary.dictionary();
    for (let i = 0; i < size; i++) dictionary.setObject_forKey_(valueOf(i), NSString.stringWithString_(`key-${i}`));
    return dictionary;
  };
  const nestedArray = (size: number, levels: number): ObjC.Object => {
    if (levels === 1) return arrayOf(size);
    const array = NSMutableArray.array();
    for (let i = 0; i < size; i++) array.addObject_(nestedArray(size, levels - 1));
    return array;
  };
  const nested = dictionaryOf(10, () => dictionaryOf(10)).retain();
  const callNested = performSelector("receiveDictionary:", nested.handle);
  const hookNested = (decoderSettings: object) => hook({}, "-receiveDictionary:", { params: [["NSDictionary *", "value", decoderSettings]] });
  const objects: [type: string, method: string, object: ObjC.Object][] = [
    ["NSString", "receiveString:", string],
    ...[10, 100, 1000].map((length): [string, string, ObjC.Object] => [
      `NSString of ${length} characters`,
      "receiveString:",
      NSString.stringWithString_("x".repeat(length)),
    ]),
    ["NSData", "receiveData:", string.dataUsingEncoding_(4)],
    ["NSNumber", "receiveNumber:", NSNumber.numberWithInteger_(42)],
    ["NSURL", "receiveURL:", NSURL.URLWithString_(NSString.stringWithString_("https://example.com/login"))],
    ["NSArray", "receiveArray:", NSArray.arrayWithObject_(string).arrayByAddingObject_(string)],
    ["NSURLRequest", "receiveNumber:", urlRequest()],
    ...[1, 10, 100].map((size): [string, string, ObjC.Object] => [`NSArray of ${size} strings`, "receiveArray:", arrayOf(size)]),
    ...[
      [10, 2],
      [10, 3],
      [1, 5],
      [1, 10],
    ].map(([size, levels]): [string, string, ObjC.Object] => [
      `NSArray of ${size} elements per level, ${levels} levels`,
      // Takes any object, while an array of -receiveArray: has only strings.
      "receiveNumber:",
      nestedArray(size, levels),
    ]),
    ["NSDictionary of 10 strings", "receiveDictionary:", dictionaryOf(10)],
    ["NSDictionary of 100 strings", "receiveDictionary:", dictionaryOf(100)],
    ["NSDictionary of 10 NSDictionaries of 10 strings", "receiveDictionary:", nested],
  ];
  const hook = (settings: InputSettings = {}, method = "-receiveInt:", declaration: object = {}) => ({
    config: { hookCollections: [{ objcClass: "MastgObjcTest", hooks: [{ method, settings, ...declaration }] }] },
  });
  const argFilter = (equals: number) => ({ params: [["NSInteger", "value", { argFilter: { equals } }]] });
  const otherInt = argFilter(1);
  const matching = { callerFilter: { equals: OBJC_CALLING_MODULE } };
  const notMatching = { callerFilter: { equals: "libobjc.A.dylib" } };
  return (
    [
      { name: "not hooked", calls: "notHooked", measuresSeries: true, prepareCalls },
      { name: "hook with nil", calls: "recorded", prepareCalls: performSelector("receiveNumber:", NULL), ...hook({}, "-receiveNumber:") },
      { name: "hook with an int", calls: "recorded", measuresSeries: true, prepareCalls, ...hook() },
      ...objects.map(([type, method, object]) => ({
        name: `hook with an ${type}`,
        calls: "recorded",
        prepareCalls: performSelector(method, object.retain().handle),
        ...hook({}, `-${method}`),
      })),
      {
        name: "hook with an NSDictionary of 10 NSDictionaries of 10 strings, maxItems 3",
        calls: "recorded",
        prepareCalls: callNested,
        ...hookNested({ maxItems: 3 }),
      },
      {
        name: "hook with an NSDictionary of 10 NSDictionaries of 10 strings, maxDepth 1",
        calls: "recorded",
        prepareCalls: callNested,
        ...hookNested({ maxDepth: 1 }),
      },
      { name: "hook with an int, nativeStackTrace", calls: "recorded", prepareCalls, ...hook({ nativeStackTrace: true }) },
      ...[5, 16].map((maxStackFrames) => ({
        name: `hook with an int, nativeStackTrace, deep stack, ${maxStackFrames} frames`,
        calls: "recorded",
        onlyParts: true,
        prepareCalls: receiveIntFromDeepStack(),
        ...hook({ nativeStackTrace: true, maxStackFrames }),
      })),
      { name: "argFilter matches", calls: "recorded", measuresSeries: true, prepareCalls, ...hook({}, "-receiveInt:", argFilter(0)) },
      { name: "argFilter drops", calls: "dropped", measuresSeries: true, prepareCalls, ...hook({}, "-receiveInt:", otherInt) },
      {
        name: "argFilter drops, nativeStackTrace",
        calls: "dropped",
        prepareCalls,
        ...hook({ nativeStackTrace: true }, "-receiveInt:", otherInt),
      },
      { name: "callerFilter matches", calls: "recorded", measuresSeries: true, prepareCalls, ...hook(matching) },
      { name: "callerFilter drops", calls: "dropped", measuresSeries: true, prepareCalls, ...hook(notMatching) },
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
  const prepareCalls = callThroughLfind(target, ptr(42));
  const hook = (settings: InputSettings = {}, declaration: object = {}) => ({
    prepareCalls,
    config: { hookCollections: [{ swiftEnum: "MASTestApp.MastgAbiCatalog", hooks: [{ method: "passInt(_:)", settings, ...declaration }] }] },
  });
  const argFilter = (equals: number) => ({ params: [["Int", "value", { argFilter: { equals } }]] });
  const otherInt = argFilter(1);
  const callTarget = new NativeFunction(target, "pointer", ["pointer"]);
  return (
    [
      { name: "not hooked", calls: "notHooked", measuresSeries: true, prepareCalls },
      { name: "hook with an Int", calls: "recorded", measuresSeries: true, ...hook() },
      { name: "hook with an Int, nativeStackTrace", calls: "recorded", ...hook({ nativeStackTrace: true }) },
      ...[5, 16].map((maxStackFrames) => ({
        name: `hook with an Int, nativeStackTrace, deep stack, ${maxStackFrames} frames`,
        calls: "recorded",
        onlyParts: true,
        ...hook({ nativeStackTrace: true, maxStackFrames }),
        prepareCalls: callFromDeepStack(() => callTarget(ptr(42))),
      })),
      { name: "argFilter matches", calls: "recorded", measuresSeries: true, ...hook({}, argFilter(42)) },
      { name: "argFilter drops", calls: "dropped", measuresSeries: true, ...hook({}, otherInt) },
      { name: "argFilter drops, nativeStackTrace", calls: "dropped", ...hook({ nativeStackTrace: true }, otherInt) },
      { name: "callerFilter matches", calls: "recorded", measuresSeries: true, ...hook(MATCHING) },
      { name: "callerFilter drops", calls: "dropped", measuresSeries: true, ...hook(NOT_MATCHING) },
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
    const values = Memory.alloc(Math.max(1, count) * Process.pointerSize);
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
  return fromNSData(bytes.handle);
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
  const texts = (size: number) => Array.from({ length: size }, (_, i) => `frooky-value-${i}`);
  const values: [label: string, kind: string, type: string, method: string, words: () => Words][] = [
    ["a String", "swiftEnum", "MastgAbiCatalog", "passString", () => swiftWords(string, "frooky-secret-42")],
    ...[10, 100, 1000].map((length): [string, string, string, string, () => Words] => [
      `a String of ${length} characters`,
      "swiftEnum",
      "MastgAbiCatalog",
      "passString",
      () => swiftWords(string, "x".repeat(length)),
    ]),
    ["an Int?", "swiftEnum", "MastgAbiCatalog", "passOptionalInt", () => swiftWords(optional(int), { some: 42 })],
    ["a String?", "swiftEnum", "MastgAbiCatalog", "passOptionalString", () => swiftWords(optional(string), { some: "frooky-secret-42" })],
    ["a Data of 16 bytes", "swiftEnum", "MastgAbiCatalog", "passData", () => dataWords(16)],
    ["a Data of 1000 bytes", "swiftEnum", "MastgAbiCatalog", "passData", () => dataWords(1000)],
    ["a [String] of 2", "swiftEnum", "MastgAbiCatalog", "passStringArray", () => swiftWords(array(string), ["frooky", "secret"])],
    ...[1, 10, 100].map((size): [string, string, string, string, () => Words] => [
      `a [String] of ${size}`,
      "swiftEnum",
      "MastgAbiCatalog",
      "passStringArray",
      () => swiftWords(array(string), texts(size)),
    ]),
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
  ["9 Ints", "passNineInts"],
  ["an inout Int", "passInout"],
  ["a struct in a struct", "passLabeled"],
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

// No function of the app takes such a list.
function nestedArrayCases(): BenchmarkCase[] {
  const texts = (levels: number): SwiftValue =>
    Array.from({ length: 10 }, (_, i) => (levels === 1 ? `frooky-value-${i}` : texts(levels - 1))) as SwiftValue;
  return [2, 3].map((levels) => {
    const type = `${"[".repeat(levels)}String${"]".repeat(levels)}`;
    let metadata = metadataFor("Swift.String")!;
    for (let level = 0; level < levels; level++) metadata = metadataFor("Swift.Array", [metadata])!;
    return {
      name: `swift: a ${type} of 10 elements per level`,
      calls: "notHooked",
      prepareCalls: () => ({ call() {} }),
      runOnThread: runOnNewThread,
      decodeAlone: (measure) =>
        withSwiftValue(metadata, texts(levels), (value) => {
          const decoder = decoderFor(type);
          return measure(() => decoder.decode(value));
        }),
    };
  });
}

// CFDictionaryApplyFunction() calls a function with a key, a value and a pointer of its caller.
const DICTIONARY_SIZE = 1000;

function callThroughCFDictionary(target: NativePointer, value: NativePointer, context: NativePointer): PrepareCalls {
  const coreFoundation = (name: string, returnType: NativeFunctionReturnType, count: number) =>
    new NativeFunction(Module.getGlobalExportByName(name), returnType, Array(count).fill("pointer")) as NativeFunction<any, NativePointer[]>;
  const createDictionary = coreFoundation("CFDictionaryCreateMutable", "pointer", 4);
  const addValue = coreFoundation("CFDictionaryAddValue", "void", 3);
  const applyFunction = coreFoundation("CFDictionaryApplyFunction", "void", 3);
  const dictionaries = new Map<number, NativePointer>();
  const dictionaryOf = (size: number): NativePointer => {
    const dictionary = createDictionary(NULL, NULL, NULL, NULL);
    // 0 isn't a valid key.
    for (let key = 1; key <= size; key++) addValue(dictionary, ptr(key), value);
    dictionaries.set(size, dictionary);
    return dictionary;
  };
  return (count) => {
    const sizes = [...Array<number>(Math.floor(count / DICTIONARY_SIZE)).fill(DICTIONARY_SIZE), count % DICTIONARY_SIZE];
    const applied = sizes.map((size) => dictionaries.get(size) ?? dictionaryOf(size));
    return {
      call() {
        for (const dictionary of applied) applyFunction(dictionary, target, context);
      },
    };
  };
}

const REQUEST_SELECTOR = "receive:request:buffer:";
// The invocation doesn't keep it alive.
const REQUEST_BUFFER = Memory.alloc(16);

// -[NSInvocation invoke] calls the method with the same arguments each time.
function invocationOf(target: ObjC.Object, selector: string, values: NativePointer[]): ObjC.Object {
  const invocation = ObjC.classes.NSInvocation.invocationWithMethodSignature_(target.methodSignatureForSelector_(ObjC.selector(selector))).retain();
  invocation.setTarget_(target);
  invocation.setSelector_(ObjC.selector(selector));
  values.forEach((value, i) => invocation.setArgument_atIndex_(Memory.alloc(Process.pointerSize).writePointer(value), i + 2));
  return invocation;
}

const INVOCATIONS_OF_DEEP_STACK = 12;

// Each invocation calls the next one, which adds frames of CoreFoundation to the stack.
function receiveIntFromDeepStack(): PrepareCalls {
  let invocation = invocationOf(ObjC.classes.MastgObjcTest.new(), "receiveInt:", [NULL]);
  for (let i = 0; i < INVOCATIONS_OF_DEEP_STACK; i++) invocation = invocationOf(invocation, "invoke", []);
  return callOnCopies(invocation, "invoke");
}

function objcEndToEndCases(receiveRequest: NativePointer): BenchmarkCase[] {
  const addMethod = new NativeFunction(Module.getGlobalExportByName("class_addMethod"), "bool", ["pointer", "pointer", "pointer", "pointer"]);
  addMethod(ObjC.classes.MastgObjcTest.handle, ObjC.selector(REQUEST_SELECTOR), receiveRequest, Memory.allocUtf8String("i@:i@^v"));
  const method = ObjC.classes.MastgObjcTest[`- ${REQUEST_SELECTOR}`] as ObjC.ObjectMethod;
  const number = (settings: object = {}) => ["int", "number", settings];
  const others = [
    ["NSURLRequest *", "request"],
    ["void *", "buffer", { direction: "inout", decoder: "hex", slice: { length: 16 } }],
  ];
  // Every call matches.
  const argFilter = { min: 0 };
  return endToEndCases(
    "objc",
    {
      prepareCalls: callOnCopies(
        invocationOf(ObjC.classes.MastgObjcTest.new(), REQUEST_SELECTOR, [ptr(42), urlRequest().handle, REQUEST_BUFFER]),
        "invoke",
      ),
      runOnThread: runOnNewThread,
      attach() {
        // Without a jailbreak, only the method can be replaced.
        if (Process.codeSigningPolicy === "required") {
          const original = method.implementation as unknown as NativePointer & ((...args: unknown[]) => unknown);
          method.implementation = ObjC.implement(method, (...args: unknown[]) => original(...args));
          return () => (method.implementation = original);
        }
        const listener = Interceptor.attach(method.implementation, { onEnter() {}, onLeave() {} });
        return () => listener.detach();
      },
    },
    (settings, declaration) => ({
      hookCollections: [{ objcClass: "MastgObjcTest", hooks: [{ method: `-${REQUEST_SELECTOR}`, settings, ...declaration }] }],
    }),
    [
      { name: "simple hook", decodes: { params: [], returns: false } },
      { name: "simple decoder", decodes: { params: [0], returns: false } },
      { name: "complex decoder", decodes: { params: [0, 1], returns: false } },
      { name: "return value", decodes: { params: [0, 1], returns: true } },
      { name: "inout", declaration: { params: [number(), ...others] }, decodes: { params: [0, 1, 2], returns: true } },
      { name: "nativeStackTrace", settings: { nativeStackTrace: true } },
      { name: "argFilter", declaration: { params: [number({ argFilter }), ...others] } },
      { name: "callerFilter", settings: { callerFilter: { equals: OBJC_CALLING_MODULE } } },
      { name: "set", declaration: { params: [number({ argFilter, set: 43 }), ...others] } },
    ],
  );
}

function swiftEndToEndCases(module: Module): BenchmarkCase[] {
  const symbols = module.enumerateSymbols().filter(({ name, address }) => name.includes("MastgBenchmark") && !address.isNull());
  const addressOf = (method: string) => {
    const symbol = symbols.find(({ name }) => Swift.demangle(name)?.startsWith(`static MASTestApp.MastgBenchmark.${method}(`));
    if (!symbol) throw new Error(`no symbol of ${method}`);
    return symbol.address;
  };
  const target = addressOf("receive");
  return endToEndCases(
    "swift",
    {
      // It returns 1, so lfind() doesn't stop.
      prepareCalls: callThroughLfind(addressOf("callReceive")),
      runOnThread: runOnNewThread,
      attach() {
        const listener = Interceptor.attach(target, { onEnter() {}, onLeave() {} });
        return () => listener.detach();
      },
    },
    (settings, declaration) => ({
      hookCollections: [{ swiftEnum: "MASTestApp.MastgBenchmark", hooks: [{ method: "receive", settings, ...declaration }] }],
    }),
    [
      { name: "simple hook", decodes: { params: [], returns: false } },
      { name: "simple decoder", decodes: { params: [0, 2], returns: false } },
      { name: "text decoder", decodes: { params: [0, 1, 2], returns: false } },
      { name: "return value", decodes: { params: [0, 1, 2], returns: true } },
      { name: "nativeStackTrace", settings: { nativeStackTrace: true } },
      { name: "argFilter", declaration: { params: [["Bool", "a", { argFilter: { equals: true } }], "String", "Double"] } },
      { name: "callerFilter", settings: { callerFilter: { equals: module.name } } },
    ],
  );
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
    const { module, address } = appFunction(PASS_INT);
    const receiveRequest = appFunction(RECEIVE_REQUEST).address;
    const callRequest = new NativeFunction(receiveRequest, "int", ["int", "pointer", "pointer"]);
    const requestTarget = {
      address: receiveRequest,
      caller: "CoreFoundation",
      prepareCalls: (_number: number, socketAddress: NativePointer, buffer: NativePointer) =>
        callThroughCFDictionary(receiveRequest, socketAddress, buffer),
      runOnThread: runOnNewThread,
      prepareDeepCalls: callFromDeepStack(() => callRequest(42, NULL, NULL)),
      hasJavaStack: false,
    };
    return [
      ...nativeCases(module, address),
      ...nativeRequestCases(requestTarget),
      ...objcCases(),
      ...objcEndToEndCases(receiveRequest),
      ...swiftCases(address),
      ...swiftValueCases(module),
      ...passedValueCases(module),
      ...nestedArrayCases(),
      ...swiftEndToEndCases(module),
    ];
  },
  stressCases,
);
