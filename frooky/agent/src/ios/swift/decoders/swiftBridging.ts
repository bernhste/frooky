import ObjC from "frida-objc-bridge";
import { TargetContextDescriptor, TargetModuleContextDescriptor, TargetTypeContextDescriptor } from "frida-swift-bridge/dist/abi/metadata.js";
import { ContextDescriptorKind } from "frida-swift-bridge/dist/abi/metadatavalues.js";
import { findSymbolWithPrefix } from "../swiftMethodSymbols";

// Values of Foundation's structs as the Objective-C objects they bridge to, e.g. a `Foundation.URL` as its `NSURL`, by
// calling the struct's `_bridgeToObjectiveC()`, which every type that bridges to Objective-C has. Its result is retained
// (+1): bridgedObject() hands it to `use`, then releases it.

const KIND_LETTERS = new Map([
  [ContextDescriptorKind.Class, "C"],
  [ContextDescriptorKind.Struct, "V"],
  [ContextDescriptorKind.Enum, "O"],
]);

// guards against a corrupt parent chain; types are nested a few levels deep
const MAX_NESTING = 32;

// A type's mangled name from its descriptor, e.g. `10Foundation3URLV`, or undefined for a type in an extension or a
// private one, whose descriptor chain has other contexts
export function mangledTypeName(descriptor: NativePointer): string | undefined {
  const parts: string[] = [];
  let context: NativePointer | null = descriptor;
  for (let depth = 0; context && depth < MAX_NESTING; depth++) {
    const kind = new TargetContextDescriptor(context).getKind();
    if (kind === ContextDescriptorKind.Module) {
      const module = new TargetModuleContextDescriptor(context).name;
      const prefix = module === "Swift" ? "s" : module === "__C" ? "So" : `${module.length}${module}`;
      return [prefix, ...parts].join("");
    }
    const letter = KIND_LETTERS.get(kind);
    if (!letter) return undefined;
    const name = new TargetTypeContextDescriptor(context).name;
    if (!/^\w+$/.test(name)) return undefined;
    parts.unshift(`${name.length}${name}${letter}`);
    const parent: NativePointer | undefined = (new TargetContextDescriptor(context).parent as TargetContextDescriptor["parent"] | null)?.get();
    context = parent && !parent.isNull() ? parent.strip() : null;
  }
  return undefined;
}

const bridgeFunctions = new Map<string, NativePointer | null>();

// The `_bridgeToObjectiveC()` of a type, e.g. `$s10Foundation3URLV19_bridgeToObjectiveCSo5NSURLCyF`, an export of the
// type's module
function bridgeFunction(descriptor: NativePointer): NativePointer | null {
  const key = descriptor.toString();
  if (!bridgeFunctions.has(key)) {
    const mangled = mangledTypeName(descriptor);
    const module = Process.findModuleByAddress(descriptor);
    const address = mangled && module ? findSymbolWithPrefix(module, `$s${mangled}19_bridgeToObjectiveC`) : undefined;
    bridgeFunctions.set(key, address ? address.strip() : null);
  }
  return bridgeFunctions.get(key)!;
}

let selfCall: NativeFunction<NativePointer, [NativePointer, NativePointer]> | undefined;

// Calls a Swift method without arguments that returns a reference, with `self` by address in x20, as a struct whose
// layout is private to its library is passed: (function, self) -> x0. x20 is callee-saved, so it is restored.
function callWithIndirectSelf(target: NativePointer, self: NativePointer): NativePointer {
  if (!selfCall) {
    const code = Memory.alloc(Process.pageSize);
    Memory.patchCode(code, 64, (address) => {
      const writer = new Arm64Writer(address, { pc: code });
      writer.putPushRegReg("x20", "x30");
      writer.putMovRegReg("x20", "x1");
      writer.putBlrRegNoAuth("x0");
      writer.putPopRegReg("x20", "x30");
      writer.putRet();
      writer.flush();
    });
    selfCall = new NativeFunction(code, "pointer", ["pointer", "pointer"]);
  }
  return selfCall(target, self);
}

// Calls a Swift method without arguments that returns a reference, with `self` passed directly in `words` x registers
function callWithDirectSelf(target: NativePointer, self: NativePointer, words: number): NativePointer {
  const argTypes: NativeFunctionArgumentType[] = Array(words).fill("uint64");
  const call = new NativeFunction(target, "pointer", argTypes) as unknown as (...args: UInt64[]) => NativePointer;
  return call(...Array.from({ length: words }, (_, i) => self.add(i * Process.pointerSize).readU64()));
}

// The object a value bridges to, given to `use`, or undefined if its type doesn't bridge. `words` passes the value
// directly in x registers instead, e.g. both words of a `Foundation.Data`.
export function bridgedObject<T>(descriptor: NativePointer, value: NativePointer, use: (object: ObjC.Object) => T, words?: number): T | undefined {
  const target = bridgeFunction(descriptor);
  if (!target || !ObjC.available) return undefined;
  const handle = words === undefined ? callWithIndirectSelf(target, value) : callWithDirectSelf(target, value, words);
  if (handle.isNull()) return undefined;
  const object = new ObjC.Object(handle);
  try {
    return use(object);
  } finally {
    object.release();
  }
}
