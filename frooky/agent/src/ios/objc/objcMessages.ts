import ObjC from "frida-objc-bridge";

type Message<R> = (receiver: NativePointer, ...args: (NativePointer | number)[]) => R;

// Every new ObjC.Object looks up its methods again, which takes ~100 us, so values are read by sending their messages directly.
function message<R>(selectorName: string, returnType: NativeFunctionReturnType, argTypes: NativeFunctionArgumentType[] = []): Message<R> {
  let send: ((receiver: NativePointer, selector: NativePointer, ...args: (NativePointer | number)[]) => unknown) | undefined;
  let selector: NativePointer;
  return (receiver, ...args) => {
    if (send === undefined) {
      selector = ObjC.selector(selectorName);
      send = new NativeFunction(Module.getGlobalExportByName("objc_msgSend"), returnType, [
        "pointer",
        "pointer",
        ...argTypes,
      ]) as unknown as typeof send;
    }
    return send!(receiver, selector, ...args) as R;
  };
}

export const objcMessages = {
  length: message<UInt64>("length", "size_t"),
  count: message<UInt64>("count", "size_t"),
  description: message<NativePointer>("description", "pointer"),
  utf8String: message<NativePointer>("UTF8String", "pointer"),
  substringToIndex: message<NativePointer>("substringToIndex:", "pointer", ["size_t"]),
  dataUsingEncoding: message<NativePointer>("dataUsingEncoding:allowLossyConversion:", "pointer", ["size_t", "bool"]),
  bytes: message<NativePointer>("bytes", "pointer"),
  objCType: message<NativePointer>("objCType", "pointer"),
  boolValue: message<number>("boolValue", "bool"),
  doubleValue: message<number>("doubleValue", "double"),
  longLongValue: message<Int64>("longLongValue", "int64"),
  unsignedLongLongValue: message<UInt64>("unsignedLongLongValue", "uint64"),
  stringValue: message<NativePointer>("stringValue", "pointer"),
  absoluteString: message<NativePointer>("absoluteString", "pointer"),
  objectAtIndex: message<NativePointer>("objectAtIndex:", "pointer", ["size_t"]),
  objectForKey: message<NativePointer>("objectForKey:", "pointer", ["pointer"]),
  objectEnumerator: message<NativePointer>("objectEnumerator", "pointer"),
  keyEnumerator: message<NativePointer>("keyEnumerator", "pointer"),
  nextObject: message<NativePointer>("nextObject", "pointer"),
};
