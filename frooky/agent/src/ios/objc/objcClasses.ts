import ObjC from "frida-objc-bridge";

type CopyImageNames = (outCount: NativePointer) => NativePointer;
type CopyClassNamesForImage = (image: NativePointer, outCount: NativePointer) => NativePointer;

let copyImageNamesFn: CopyImageNames | undefined;
let copyClassNamesForImageFn: CopyClassNamesForImage | undefined;

let cachedClassCount = -1;
let cachedClassNames: string[] = [];

// Uses objc_getClassList directly: ObjC.enumerateLoadedClassesSync() resolves owners via ModuleMap.findPath(class_getName(cls)),
// which drops dyld shared cache classes whose name strings live in the shared __OBJC_RO mapping outside __TEXT.
export function loadedObjcClassNames(): readonly string[] {
  const api = ObjC.api;
  const count: number = api.objc_getClassList(NULL, 0);
  if (count === cachedClassCount) return cachedClassNames;

  const buffer = Memory.alloc(count * Process.pointerSize);
  const actual = api.objc_getClassList(buffer, count) as number;
  const filled = Math.min(count, actual);
  const names: string[] = new Array(filled);
  for (let i = 0; i < filled; i++) {
    const cls = buffer.add(i * Process.pointerSize).readPointer();
    names[i] = api.class_getName(cls).readUtf8String()!;
  }
  if (actual === count) {
    cachedClassCount = count;
    cachedClassNames = names;
  }
  return names;
}

// On the iOS Simulator, libobjc prefixes system image paths with the SimRuntime mount root while Frida reports virtual paths.
function matchesAnyModulePath(imagePath: string, exactPaths: Set<string>, suffixes: string[]): boolean {
  if (exactPaths.has(imagePath)) return true;
  for (let i = 0; i < suffixes.length; i++) {
    const suffix = suffixes[i];
    if (imagePath.endsWith(suffix) || suffix.endsWith(imagePath)) return true;
  }
  return false;
}

export function objcClassNamesInModules(modules: readonly Module[]): string[];
export function objcClassNamesInModules(modules: readonly Module[], maxImages: number): string[] | null;
export function objcClassNamesInModules(modules: readonly Module[], maxImages = Infinity): string[] | null {
  if (modules.length === 0 || maxImages <= 0) return modules.length === 0 ? [] : null;
  copyImageNamesFn ??= new NativeFunction(Module.getGlobalExportByName("objc_copyImageNames"), "pointer", ["pointer"]);
  copyClassNamesForImageFn ??= new NativeFunction(Module.getGlobalExportByName("objc_copyClassNamesForImage"), "pointer", ["pointer", "pointer"]);
  const freeFn = ObjC.api.free as (ptr: NativePointer) => void;

  const exactPaths = new Set<string>();
  const suffixes: string[] = [];
  for (const m of modules) {
    exactPaths.add(m.path);
    if (m.path.startsWith("/")) suffixes.push(m.path);
  }

  const imageCountPtr = Memory.alloc(4);
  const images = copyImageNamesFn(imageCountPtr);
  if (images.isNull()) return [];

  const names: string[] = [];
  try {
    const imageCount = imageCountPtr.readU32();
    const matchedImages: NativePointer[] = [];
    for (let i = 0; i < imageCount; i++) {
      const imagePtr = images.add(i * Process.pointerSize).readPointer();
      const imagePath = imagePtr.readUtf8String();
      if (!imagePath || !matchesAnyModulePath(imagePath, exactPaths, suffixes)) continue;
      if (matchedImages.length >= maxImages) return null;
      matchedImages.push(imagePtr);
    }

    const classCountPtr = Memory.alloc(4);
    for (const imagePtr of matchedImages) {
      const classes = copyClassNamesForImageFn(imagePtr, classCountPtr);
      if (classes.isNull()) continue;
      try {
        const classCount = classCountPtr.readU32();
        for (let j = 0; j < classCount; j++) {
          const name = classes
            .add(j * Process.pointerSize)
            .readPointer()
            .readUtf8String();
          if (name) names.push(name);
        }
      } finally {
        freeFn(classes);
      }
    }
  } finally {
    freeFn(images);
  }
  return names;
}
