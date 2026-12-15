import ObjC from "frida-objc-bridge";
import { SwiftTypeKind } from "../shared/hook/hookDeclaration";
import { compileNamePattern } from "../shared/utils";
import { loadedObjcClassNames } from "./objc/objcClasses";

// System libraries and frameworks rarely loaded by default; each loads once per process, so each call picks the next unloaded one.

const FRAMEWORKS = [
  { name: "EventKit", objcClass: "EKEventStore" },
  { name: "Contacts", objcClass: "CNContactStore" },
  { name: "CallKit", objcClass: "CXCallObserver" },
  { name: "HomeKit", objcClass: "HMHomeManager" },
  { name: "PassKit", objcClass: "PKPassLibrary" },
  { name: "MessageUI", objcClass: "MFMailComposeViewController" },
  { name: "WatchConnectivity", objcClass: "WCSession" },
  { name: "CoreNFC", objcClass: "NFCNDEFReaderSession" },
  { name: "AdSupport", objcClass: "ASIdentifierManager" },
  { name: "MetricKit", objcClass: "MXMetricManager" },
  { name: "NotificationCenter", objcClass: "NCWidgetController" },
  { name: "CoreAudioKit", objcClass: "CABTMIDICentralViewController" },
];

const LIBRARIES = [
  "/usr/lib/libexslt.0.dylib",
  "/usr/lib/libffi.dylib",
  "/usr/lib/libform.5.4.dylib",
  "/usr/lib/libFosl_dynamic.dylib",
  "/usr/lib/libpcap.A.dylib",
  "/usr/lib/libxslt.1.dylib",
  "/usr/lib/libmecab.dylib",
  "/usr/lib/libbsm.0.dylib",
  "/usr/lib/libncurses.5.4.dylib",
  "/usr/lib/libarchive.2.dylib",
  "/usr/lib/libbz2.1.0.dylib",
  "/usr/lib/liblzma.5.dylib",
];

// Large pool because loading one framework also loads its dependencies; frameworks absent on the current iOS version are skipped.
const MORE_FRAMEWORKS = [
  "AdServices",
  "DeviceCheck",
  "ExternalAccessory",
  "IdentityLookup",
  "SafetyKit",
  "SensorKit",
  "ShazamKit",
  "SoundAnalysis",
  "VideoSubscriberAccount",
  "NaturalLanguage",
  "GameplayKit",
  "Speech",
  "LinkPresentation",
  "AddressBookUI",
  "AssetsLibrary",
  "CarPlay",
  "ClassKit",
  "CoreHaptics",
  "CoreMIDI",
  "CoreMotion",
  "CoreSpotlight",
  "EventKitUI",
  "HealthKit",
  "IntentsUI",
  "MediaPlayer",
  "Messages",
  "ModelIO",
  "MultipeerConnectivity",
  "PDFKit",
  "PencilKit",
  "PhotosUI",
  "PushKit",
  "QuickLook",
  "ReplayKit",
  "SafariServices",
  "SceneKit",
  "SpriteKit",
  "StoreKit",
  "VisionKit",
];

const used = new Set<string>();
let dlopenPreflight: NativeFunction<number, [NativePointer]> | undefined;

const frameworkPath = (name: string) => `/System/Library/Frameworks/${name}.framework/${name}`;
const fileName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

function canLoad(path: string): boolean {
  dlopenPreflight ??= new NativeFunction(Module.getGlobalExportByName("dlopen_preflight"), "bool", ["pointer"]);
  return dlopenPreflight(Memory.allocUtf8String(path)) !== 0;
}

function unavailable(name: string, objcClass?: string, pattern?: string, loadedClasses?: () => readonly string[]): string | null {
  const path = frameworkPath(name);
  if (used.has(path)) return `${name} used`;
  const module = Process.findModuleByName(name);
  if (module !== null) return `${name} loaded (${module.path})`;
  if (objcClass !== undefined && objcClass in ObjC.classes) return `${name}: class ${objcClass} known`;
  if (pattern !== undefined) {
    const compiled = compileNamePattern(pattern);
    const match = loadedClasses!().find((cls) => compiled.test(cls));
    if (match !== undefined) return `${name}: ${pattern} matches ${match}`;
  }
  if (!canLoad(path)) return `${name} absent`;
  return null;
}

export function unloadedFramework(patternOf?: (objcClass: string) => string): {
  name: string;
  objcClass: string;
  pattern: string;
  load: () => Module;
} {
  const reasons: string[] = [];
  let classes: readonly string[] | undefined;
  const loadedClasses = () => (classes ??= loadedObjcClassNames());
  const framework = FRAMEWORKS.find(({ name, objcClass }) => {
    const reason = unavailable(name, objcClass, patternOf?.(objcClass), loadedClasses);
    if (reason !== null) reasons.push(reason);
    return reason === null;
  });
  if (!framework) throw new Error(`The test needs a framework that isn't loaded, but none is: ${reasons.join("; ")}`);
  const path = frameworkPath(framework.name);
  used.add(path);
  const pattern = patternOf ? patternOf(framework.objcClass) : framework.objcClass;
  return { ...framework, pattern, load: () => Module.load(path) };
}

// Ordered oldest iOS first.
const SWIFT_FRAMEWORKS: { name: string; swiftKind: SwiftTypeKind; swiftType: string }[] = [
  { name: "FamilyControls", swiftKind: "enum", swiftType: "FamilyControls.FamilyControlsError" },
  { name: "MusicKit", swiftKind: "struct", swiftType: "MusicKit.MusicAuthorization" },
  { name: "Charts", swiftKind: "struct", swiftType: "Charts.BarMark" },
  { name: "WeatherKit", swiftKind: "class", swiftType: "WeatherKit.WeatherService" },
  { name: "NearbyInteraction", swiftKind: "enum", swiftType: "NearbyInteraction.NIAlgorithmConvergenceStatus" },
  { name: "MatterSupport", swiftKind: "struct", swiftType: "MatterSupport.MatterAddDeviceRequest" },
  { name: "TipKit", swiftKind: "enum", swiftType: "TipKit.Tips" },
  { name: "WorkoutKit", swiftKind: "class", swiftType: "WorkoutKit.WorkoutScheduler" },
];

export function unloadedSwiftFramework(): { name: string; swiftKind: SwiftTypeKind; swiftType: string; load: () => Module } {
  const reasons: string[] = [];
  const framework = SWIFT_FRAMEWORKS.find(({ name }) => {
    const reason = unavailable(name);
    if (reason !== null) reasons.push(reason);
    return reason === null;
  });
  if (!framework) throw new Error(`The test needs a Swift framework that isn't loaded, but none is: ${reasons.join("; ")}`);
  const path = frameworkPath(framework.name);
  used.add(path);
  return { ...framework, load: () => Module.load(path) };
}

export function loadAnotherModule(): Module {
  const candidates = [...LIBRARIES, ...MORE_FRAMEWORKS.map(frameworkPath)];
  const loadedPaths = new Set(Process.enumerateModules().map(({ path }) => path));
  const reasons: string[] = [];
  for (const path of candidates) {
    if (used.has(path) || loadedPaths.has(path) || Process.findModuleByName(fileName(path)) !== null) {
      reasons.push(`${fileName(path)} ${used.has(path) ? "used" : "loaded"}`);
      continue;
    }
    used.add(path);
    try {
      const module = Module.load(path);
      if (loadedPaths.has(module.path)) {
        reasons.push(`${fileName(path)} alias of ${module.path}`);
        continue;
      }
      return module;
    } catch (e) {
      reasons.push(`${fileName(path)}: ${e}`);
    }
  }
  throw new Error(`The test needs a module that isn't loaded, but none of the candidates is: ${reasons.join("; ")}`);
}

export function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`${what} took over ${ms} ms`)), ms)));
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
