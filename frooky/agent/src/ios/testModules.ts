import ObjC from "frida-objc-bridge";

// Modules for the iOS agent tests that need one to load: system libraries and frameworks an app rarely loads by itself.
// Each loads once per process, so every call takes the next one that isn't loaded yet.

// frameworks with an Objective-C class each
const FRAMEWORKS = [
  { name: "EventKit", objcClass: "EKEventStore" },
  { name: "Contacts", objcClass: "CNContactStore" },
  { name: "CallKit", objcClass: "CXCallObserver" },
  { name: "HomeKit", objcClass: "HMHomeManager" },
  { name: "PassKit", objcClass: "PKPassLibrary" },
  { name: "MessageUI", objcClass: "MFMailComposeViewController" },
];

const LIBRARIES = [
  "/usr/lib/libpcap.A.dylib",
  "/usr/lib/libxslt.1.dylib",
  "/usr/lib/libexslt.0.dylib",
  "/usr/lib/libmecab.dylib",
  "/usr/lib/libbsm.0.dylib",
  "/usr/lib/libncurses.5.4.dylib",
  "/usr/lib/libarchive.2.dylib",
  "/usr/lib/libbz2.1.0.dylib",
  "/usr/lib/liblzma.5.dylib",
];

// more frameworks for loadAnotherModule(), which needs no class of theirs. Many, as loading one also loads the ones
// it links, which are then no longer candidates; a framework that this iOS version lacks is skipped.
const MORE_FRAMEWORKS = [
  "NaturalLanguage",
  "SoundAnalysis",
  "GameplayKit",
  "Speech",
  "LinkPresentation",
  "ExternalAccessory",
  "AddressBookUI",
  "AssetsLibrary",
  "CarPlay",
  "ClassKit",
  "CoreAudioKit",
  "CoreHaptics",
  "CoreMIDI",
  "CoreMotion",
  "CoreSpotlight",
  "DeviceCheck",
  "EventKitUI",
  "HealthKit",
  "IdentityLookup",
  "IntentsUI",
  "MediaPlayer",
  "Messages",
  "MetricKit",
  "ModelIO",
  "MultipeerConnectivity",
  "NearbyInteraction",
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
  "WatchConnectivity",
];

// the paths that were loaded or failed to load
const used = new Set<string>();

const frameworkPath = (name: string) => `/System/Library/Frameworks/${name}.framework/${name}`;
const fileName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

// A framework that isn't loaded, and whose Objective-C class the runtime doesn't know yet. `load()` loads it.
export function unloadedFramework(): { name: string; objcClass: string; load: () => Module } {
  const framework = FRAMEWORKS.find(
    ({ name, objcClass }) => !used.has(frameworkPath(name)) && Process.findModuleByName(name) === null && !(objcClass in ObjC.classes),
  );
  if (!framework) throw new Error(`The test needs a framework that isn't loaded, but ${FRAMEWORKS.map(({ name }) => name).join(", ")} are`);
  const path = frameworkPath(framework.name);
  used.add(path);
  return { ...framework, load: () => Module.load(path) };
}

// Loads a library (or else a framework) that wasn't loaded, which calls the module observers
export function loadAnotherModule(): Module {
  const candidates = [...LIBRARIES, ...[...FRAMEWORKS.map(({ name }) => name), ...MORE_FRAMEWORKS].map(frameworkPath)];
  const reasons: string[] = [];
  for (const path of candidates) {
    if (used.has(path) || Process.findModuleByName(fileName(path)) !== null) {
      reasons.push(`${fileName(path)} ${used.has(path) ? "used" : "loaded"}`);
      continue;
    }
    used.add(path);
    try {
      return Module.load(path);
    } catch (e) {
      // e.g. not in this iOS version
      reasons.push(`${fileName(path)}: ${e}`);
    }
  }
  throw new Error(`The test needs a module that isn't loaded, but none of the candidates is: ${reasons.join("; ")}`);
}

// `promise`, or a rejection after `ms`
export function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`${what} took over ${ms} ms`)), ms)));
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
