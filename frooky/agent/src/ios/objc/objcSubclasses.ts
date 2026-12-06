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

// the subclasses of a class by its address, valid while the number of loaded classes stays the same
const cache = new Map<string, { classCount: number; subclasses: NativePointer[] }>();

// The subclass pointers of `base`. The class list is walked once per base class and number of loaded classes; each
// class's superclass chain is followed until it reaches `base`, a class already decided, or the root.
function subclassPointers(base: NativePointer): NativePointer[] {
  const api = ObjC.api;
  const count: number = api.objc_getClassList(NULL, 0);
  const cached = cache.get(base.toString());
  if (cached?.classCount === count) return cached.subclasses;
  const buffer = Memory.alloc(count * Process.pointerSize);
  // classes registered in between are left out, as the buffer only has room for `count`
  const filled = Math.min(count, api.objc_getClassList(buffer, count) as number);

  const inherits = new Map<string, boolean>([[base.toString(), true]]);
  const subclasses: NativePointer[] = [];
  for (let i = 0; i < filled; i++) {
    const objcClass = buffer.add(i * Process.pointerSize).readPointer();
    if (objcClass.equals(base)) continue;
    const chain: string[] = [];
    let current: NativePointer = objcClass;
    let found = false;
    while (!current.isNull()) {
      const known = inherits.get(current.toString());
      if (known !== undefined) {
        found = known;
        break;
      }
      chain.push(current.toString());
      current = api.class_getSuperclass(current);
    }
    for (const key of chain) inherits.set(key, found);
    if (found) subclasses.push(objcClass);
  }
  cache.set(base.toString(), { classCount: count, subclasses });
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
