import ObjC from "frida-objc-bridge";

// Uses objc_getClassList so runtime-registered classes are included, unlike ObjC.enumerateLoadedClassesSync().
export function loadedSubclasses(base: ObjC.Object): Map<string, ObjC.Object> {
  const subclasses = new Map<string, ObjC.Object>();
  for (const subclass of subclassPointers(base.handle)) {
    subclasses.set(ObjC.api.class_getName(subclass).readUtf8String(), new ObjC.Object(subclass));
  }
  return subclasses;
}

const SUBCLASS_INDEX_SOURCE = `
#include <stdint.h>

extern int objc_getClassList (void **buffer, int buffer_count);
extern void *class_getSuperclass (void *cls);

static uint32_t
hash_ptr (const void *p, uint32_t mask)
{
  uintptr_t v = ((uintptr_t) p) >> 3;
  v ^= v >> 33;
  v *= 0xff51afd7ed558ccdULL;
  v ^= v >> 33;
  return ((uint32_t) v) & mask;
}

int
build_subclass_index (void **classes, void **supers, int32_t *next, int32_t *buckets, int count, uint32_t bucket_mask)
{
  for (uint32_t b = 0; b <= bucket_mask; b++)
    buckets[b] = -1;

  int filled = objc_getClassList (classes, count);
  if (filled > count)
    filled = count;

  for (int i = 0; i < filled; i++)
  {
    void *sup = class_getSuperclass (classes[i]);
    supers[i] = sup;
    if (sup == 0)
    {
      next[i] = -1;
      continue;
    }
    uint32_t slot = hash_ptr (sup, bucket_mask);
    next[i] = buckets[slot];
    buckets[slot] = i;
  }
  return filled;
}

int
collect_subclasses (
    void *base,
    void **classes,
    void **supers,
    const int32_t *next,
    const int32_t *buckets,
    uint32_t bucket_mask,
    void **out,
    int capacity)
{
  if (capacity <= 0)
    return 0;
  int out_count = 0;
  int cursor = 0;

  uint32_t slot = hash_ptr (base, bucket_mask);
  for (int i = buckets[slot]; i != -1; i = next[i])
  {
    if (supers[i] == base && out_count < capacity)
      out[out_count++] = classes[i];
  }

  while (cursor < out_count)
  {
    void *cur = out[cursor++];
    uint32_t cur_slot = hash_ptr (cur, bucket_mask);
    for (int i = buckets[cur_slot]; i != -1; i = next[i])
    {
      if (supers[i] == cur && out_count < capacity)
        out[out_count++] = classes[i];
    }
  }
  return out_count;
}
`;

type NativeSubclassIndex = {
  cm: CModule;
  build: NativeFunction<number, [NativePointer, NativePointer, NativePointer, NativePointer, number, number]>;
  collect: NativeFunction<number, [NativePointer, NativePointer, NativePointer, NativePointer, NativePointer, number, NativePointer, number]>;
  buffers?: {
    classes: NativePointer;
    supers: NativePointer;
    next: NativePointer;
    buckets: NativePointer;
    out: NativePointer;
    filled: number;
    bucketMask: number;
  };
};

let nativeIndex: NativeSubclassIndex | null | undefined;
let indexedClassCount = -1;
let directSubclasses = new Map<string, NativePointer[]>();
const subclassesCache = new Map<string, NativePointer[]>();

function getNativeIndex(): NativeSubclassIndex | null {
  if (nativeIndex !== undefined) return nativeIndex;
  // Without JIT or a debugger on iOS, CModule page protection faults the process rather than throwing.
  if (Process.codeSigningPolicy === "required") {
    nativeIndex = null;
    return null;
  }
  try {
    const cm = new CModule(SUBCLASS_INDEX_SOURCE, {
      objc_getClassList: Module.getGlobalExportByName("objc_getClassList"),
      class_getSuperclass: Module.getGlobalExportByName("class_getSuperclass"),
    });
    nativeIndex = {
      cm,
      build: new NativeFunction(cm.build_subclass_index, "int", ["pointer", "pointer", "pointer", "pointer", "int", "uint32"]),
      collect: new NativeFunction(cm.collect_subclasses, "int", ["pointer", "pointer", "pointer", "pointer", "pointer", "uint32", "pointer", "int"]),
    };
  } catch {
    // Code signing without JIT (e.g. non-debuggable iOS devices) disallows CModule; fall back to JS.
    nativeIndex = null;
  }
  return nativeIndex;
}

function nextPowerOfTwo(n: number): number {
  let p = 16;
  while (p < n) p *= 2;
  return p;
}

function ensureSubclassIndex(): void {
  const api = ObjC.api;
  const count: number = api.objc_getClassList(NULL, 0);
  if (count === indexedClassCount) return;

  const native = getNativeIndex();
  if (native) {
    const bucketCount = nextPowerOfTwo(Math.max(count * 2, 16));
    const bucketMask = bucketCount - 1;
    const ptrBytes = Math.max(count, 1) * Process.pointerSize;
    const classes = Memory.alloc(ptrBytes);
    const supers = Memory.alloc(ptrBytes);
    const next = Memory.alloc(Math.max(count, 1) * 4);
    const buckets = Memory.alloc(bucketCount * 4);
    const out = Memory.alloc(ptrBytes);
    const filled = native.build(classes, supers, next, buckets, count, bucketMask);
    native.buffers = { classes, supers, next, buckets, out, filled, bucketMask };
    indexedClassCount = count;
    subclassesCache.clear();
    return;
  }

  const buffer = Memory.alloc(Math.max(count, 1) * Process.pointerSize);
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
  const native = getNativeIndex();
  if (native?.buffers) {
    const { classes, supers, next, buckets, out, filled, bucketMask } = native.buffers;
    const matched = native.collect(base, classes, supers, next, buckets, bucketMask, out, filled);
    for (let i = 0; i < matched; i++) {
      subclasses.push(out.add(i * Process.pointerSize).readPointer());
    }
    subclassesCache.set(baseKey, subclasses);
    return subclasses;
  }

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

export type ObjcMethodRef = { kind: "-" | "+"; selector: string; implementation: NativePointer };

// Up to here, looking up each method in each subclass is faster than reading all methods of the subclasses.
const MAX_SINGLE_LOOKUPS = 10;

// For each method, the names of the subclasses that implement it themselves or inherit it from one that does.
export function subclassesOverriding(base: ObjC.Object, methods: readonly ObjcMethodRef[]): string[][] {
  if (methods.length <= MAX_SINGLE_LOOKUPS) return methods.map((method) => subclassesOverridingMethod(base, method));

  const overriding: string[][] = methods.map(() => []);
  for (const kind of ["-", "+"] as const) {
    const indexBySelector = new Map<string, number>();
    methods.forEach((method, i) => {
      if (method.kind === kind) indexBySelector.set(ObjC.api.sel_registerName(Memory.allocUtf8String(method.selector)).toString(), i);
    });
    if (indexBySelector.size > 0) collectOverriding(base, kind, methods, indexBySelector, overriding);
  }
  return overriding;
}

function collectOverriding(
  base: ObjC.Object,
  kind: "-" | "+",
  methods: readonly ObjcMethodRef[],
  indexBySelector: Map<string, number>,
  overriding: string[][],
): void {
  const { class_getName, class_getSuperclass, object_getClass } = ObjC.api;
  const implementationsByClass = new Map<string, Map<number, NativePointer>>();
  // A class comes after its superclass in subclassPointers().
  for (const subclass of subclassPointers(base.handle)) {
    const inherited = implementationsByClass.get(class_getSuperclass(subclass).toString());
    const own = ownImplementations(kind === "+" ? object_getClass(subclass) : subclass, indexBySelector);
    const implementations = inherited && own.size > 0 ? new Map([...inherited, ...own]) : (inherited ?? own);
    if (implementations.size === 0) continue;
    implementationsByClass.set(subclass.toString(), implementations);
    const name: string = class_getName(subclass).readUtf8String();
    for (const [i, implementation] of implementations) {
      if (!implementation.equals(methods[i].implementation)) overriding[i].push(name);
    }
  }
}

function ownImplementations(objcClass: NativePointer, indexBySelector: Map<string, number>): Map<number, NativePointer> {
  const { class_copyMethodList, free, method_getImplementation, method_getName } = ObjC.api;
  const implementations = new Map<number, NativePointer>();
  const count = Memory.alloc(4);
  const list: NativePointer = class_copyMethodList(objcClass, count);
  if (list.isNull()) return implementations;
  try {
    const n = count.readU32();
    for (let i = 0; i < n; i++) {
      const method = list.add(i * Process.pointerSize).readPointer();
      const index = indexBySelector.get(method_getName(method).toString());
      // The runtime calls the first method of a selector, e.g. that of a category.
      if (index !== undefined && !implementations.has(index)) implementations.set(index, method_getImplementation(method));
    }
  } finally {
    free(list);
  }
  return implementations;
}

function subclassesOverridingMethod(base: ObjC.Object, { kind, selector, implementation }: ObjcMethodRef): string[] {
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
