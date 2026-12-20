import ObjC from "frida-objc-bridge";
import { iosPlatform } from "../src/ios/platform";
import { InputSettings } from "../src/shared/inputParsing/inputSettings";
import { BenchmarkCase, createBenchmarkExports, PrepareCalls, runOnNewThread } from "./harness";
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
  const hook = (settings: InputSettings = {}, method = "-receiveInt:") => ({
    config: { hookCollections: [{ objcClass: "MastgObjcTest", hooks: [{ method, settings }] }] },
  });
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
  const hook = (settings: InputSettings = {}) => ({
    prepareCalls,
    config: { hookCollections: [{ swiftEnum: "MASTestApp.MastgAbiCatalog", hooks: [{ method: "passInt(_:)", settings }] }] },
  });
  return (
    [
      { name: "hook with an Int", calls: "recorded", ...hook() },
      { name: "hook with an Int, nativeStackTrace", calls: "recorded", ...hook({ nativeStackTrace: true }) },
      { name: "callerFilter matches", calls: "recorded", ...hook(MATCHING) },
      { name: "callerFilter drops", calls: "dropped", ...hook(NOT_MATCHING) },
      { name: "callerFilter drops, not", calls: "dropped", ...hook(NEGATED) },
      { name: "callerFilter drops, all other modules", calls: "dropped", ...hook(MANY_MODULES) },
    ] as BenchmarkCase[]
  ).map((benchmarkCase) => ({ ...benchmarkCase, name: `swift: ${benchmarkCase.name}`, runOnThread: runOnNewThread }));
}

rpc.exports = createBenchmarkExports(iosPlatform, () => {
  const { module, address } = nativeTarget();
  return [...nativeCases(module, address), ...objcCases(), ...swiftCases(address)];
});
