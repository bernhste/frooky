import ObjC from "frida-objc-bridge";

// Keyed by stripped (PAC-free) implementation address.
export function ownMethodsByImplementation(objcClass: ObjC.Object): Map<string, string[]> {
  const api = ObjC.api;
  const byImplementation = new Map<string, string[]>();
  const kinds: [string, NativePointer][] = [
    ["-", objcClass.handle],
    ["+", api.object_getClass(objcClass.handle)],
  ];
  for (const [kind, cls] of kinds) {
    const count = Memory.alloc(4);
    const methods: NativePointer = api.class_copyMethodList(cls, count);
    if (methods.isNull()) continue;
    try {
      const n = count.readU32();
      for (let i = 0; i < n; i++) {
        const method = methods.add(i * Process.pointerSize).readPointer();
        const address = (api.method_getImplementation(method) as NativePointer).strip().toString();
        const name = kind + api.sel_getName(api.method_getName(method)).readUtf8String();
        let list = byImplementation.get(address);
        if (!list) {
          list = [];
          byImplementation.set(address, list);
        }
        list.push(name);
      }
    } finally {
      api.free(methods);
    }
  }
  return byImplementation;
}
