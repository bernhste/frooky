import ObjC from "frida-objc-bridge";

// The loaded classes that inherit from `base`, directly or not, without `base`, by their runtime name, e.g.
// `__NSCFData` for `NSData`. Classes registered at run time are included, unlike in ObjC.enumerateLoadedClassesSync().
export function loadedSubclasses(base: ObjC.Object): Map<string, ObjC.Object> {
  const subclasses = new Map<string, ObjC.Object>();
  for (const subclass of subclassPointers(base.handle)) {
    subclasses.set(ObjC.api.class_getName(subclass).readUtf8String(), new ObjC.Object(subclass));
  }
  return subclasses;
}

// Direct subclasses by superclass address, rebuilt only when the number of loaded classes changes
let indexedClassCount = -1;
let directSubclasses = new Map<string, NativePointer[]>();
const subclassesCache = new Map<string, NativePointer[]>();

function ensureSubclassIndex(): void {
  const api = ObjC.api;
  const count: number = api.objc_getClassList(NULL, 0);
  if (count === indexedClassCount) return;

  const buffer = Memory.alloc(count * Process.pointerSize);
  // classes registered in between are left out, as the buffer only has room for `count`
  const filled = Math.min(count, api.objc_getClassList(buffer, count) as number);
  const children = new Map<string, NativePointer[]>();
  for (let i = 0; i < filled; i++) {
    const objcClass = buffer.add(i * Process.pointerSize).readPointer();
    const superClass: NativePointer = api.class_getSuperclass(objcClass);
    if (superClass.isNull()) continue;
    const superKey = superClass.toString();
    let list = children.get(superKey);
    if (!list) {
      list = [];
      children.set(superKey, list);
    }
    list.push(objcClass);
  }
  indexedClassCount = count;
  directSubclasses = children;
  subclassesCache.clear();
}

// The subclass pointers of `base`. Built by traversing the inverted superclass index once per base class and class count.
function subclassPointers(base: NativePointer): NativePointer[] {
  ensureSubclassIndex();
  const baseKey = base.toString();
  const cached = subclassesCache.get(baseKey);
  if (cached) return cached;

  const subclasses: NativePointer[] = [];
  const queue = directSubclasses.get(baseKey);
  if (queue) {
    for (let i = 0; i < queue.length; i++) subclasses.push(queue[i]);
    for (let i = 0; i < subclasses.length; i++) {
      const next = directSubclasses.get(subclasses[i].toString());
      if (next) {
        for (let j = 0; j < next.length; j++) subclasses.push(next[j]);
      }
    }
  }
  subclassesCache.set(baseKey, subclasses);
  return subclasses;
}

// The subclasses of `base` whose method (`-` instance, `+` class) for `selector` has another implementation than
// `implementation`, as they or a class between implement it themselves, by name
export function subclassesOverriding(base: ObjC.Object, kind: "-" | "+", selector: string, implementation: NativePointer): string[] {
  const api = ObjC.api;
  const sel = api.sel_registerName(Memory.allocUtf8String(selector));
  const names: string[] = [];
  for (const subclass of subclassPointers(base.handle)) {
    const method: NativePointer = kind === "+" ? api.class_getClassMethod(subclass, sel) : api.class_getInstanceMethod(subclass, sel);
    if (method.isNull()) continue;
    if (!api.method_getImplementation(method).equals(implementation)) names.push(api.class_getName(subclass).readUtf8String());
  }
  return names;
}
