import ObjC from "frida-objc-bridge";

// Uses objc_getClassList so runtime-registered classes are included, unlike ObjC.enumerateLoadedClassesSync().
export function loadedSubclasses(base: ObjC.Object): Map<string, ObjC.Object> {
  const subclasses = new Map<string, ObjC.Object>();
  for (const subclass of subclassPointers(base.handle)) {
    subclasses.set(ObjC.api.class_getName(subclass).readUtf8String(), new ObjC.Object(subclass));
  }
  return subclasses;
}

let indexedClassCount = -1;
let directSubclasses = new Map<string, NativePointer[]>();
const subclassesCache = new Map<string, NativePointer[]>();

function ensureSubclassIndex(): void {
  const api = ObjC.api;
  const count: number = api.objc_getClassList(NULL, 0);
  if (count === indexedClassCount) return;

  const buffer = Memory.alloc(count * Process.pointerSize);
  // Clamp in case classes were registered concurrently, since the buffer only holds `count` entries.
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
