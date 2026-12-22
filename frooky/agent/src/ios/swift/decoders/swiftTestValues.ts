import type { CallResult, SwiftValue } from "frida-swift-bridge";
import Swift, { isSwiftObject } from "frida-swift-bridge";
import type { Metadata } from "frida-swift-bridge/abi";
import {
  asSwiftObject,
  ClassInstance,
  enumerateTupleElements,
  getUnlabelledTupleTypeMetadata,
  MetadataKind,
  metadataFor,
  metadataOf,
  readValue,
  ValueInstance,
} from "frida-swift-bridge/abi";
import { DEFAULT_DECODER_SETTINGS } from "../../../shared/defaultValues";
import type { DecoderSettings } from "../../../shared/frookySettings";
import { canCompileCModule } from "../../../shared/testSupport";
import { findTypeMethods } from "../swiftMethodSymbols";
import { instanceFromJSNoJit } from "./swiftBridging";
import { SwiftDecoderResolver } from "./swiftDecoderResolver";

// Real Swift values for the decoder tests, handed over as a hook gets them from Swift.Interceptor.

const DECODER_VALUES = "MASTestApp.MastgTest";

const APP_VALUE_RETURN_TYPES: Record<string, { typeName: string; kind: "data" | "pointerValue" | "class" | "indirect" }> = {
  textData: { typeName: "Foundation.Data", kind: "data" },
  binaryData: { typeName: "Foundation.Data", kind: "data" },
  base64Data: { typeName: "Foundation.Data", kind: "data" },
  url: { typeName: "Foundation.URL", kind: "indirect" },
  intSet: { typeName: "Swift.Set<Swift.Int>", kind: "pointerValue" },
  dictionary: { typeName: "Swift.Dictionary<Swift.String, Swift.Int>", kind: "pointerValue" },
  box: { typeName: "MASTestApp.MastgBox", kind: "class" },
};

export function swiftMetadata(typeName: string): Metadata {
  const type = Swift.type(typeName);
  if (type === null) throw new Error(`no Swift type ${typeName}`);
  return metadataOf(type);
}

export const optionalMetadata = (wrapped: string | Metadata): Metadata =>
  metadataFor("Swift.Optional", [typeof wrapped === "string" ? swiftMetadata(wrapped) : wrapped])!;

export const tupleMetadata = (...elementTypeNames: string[]): Metadata => getUnlabelledTupleTypeMetadata(elementTypeNames.map(swiftMetadata));

// What Swift.Interceptor passes a hook for the value at `address`: decodeBorrowedValue() of frida-swift-bridge's
// runtime/interceptor.ts, which it doesn't export. Its embedsManagedReference() check is left out: a value type that
// isn't POD holds a reference unless it only has weak or unowned fields, which no value of these tests has.
function asInterceptorValue(metadata: Metadata, address: NativePointer): unknown {
  if (metadata.kind === MetadataKind.Tuple) {
    return [...enumerateTupleElements(metadata)].map((element) => asInterceptorValue(element.type, address.add(element.offset)));
  }
  if (metadata.kind === MetadataKind.Class) return asSwiftObject(new ClassInstance(address.readPointer()));
  if (metadata.kind === MetadataKind.ObjCClassWrapper) return address.readPointer();
  if (!metadata.valueWitnesses.isPOD && metadata.kind !== MetadataKind.Existential) {
    return asSwiftObject(ValueInstance.borrow(metadata, address));
  }
  return readValue(metadata, address);
}

// Writes `value` as a Swift value of the type into memory (retaining its strings and buffers) and passes `use` what a
// hook gets for it.
export function withSwiftValue<T>(type: string | Metadata, value: SwiftValue, use: (hookValue: unknown) => T): T {
  const metadata = typeof type === "string" ? swiftMetadata(type) : type;
  const instance = instanceFromJSNoJit(metadata, value);
  try {
    return use(asInterceptorValue(metadata, instance.handle));
  } finally {
    instance.dispose();
  }
}

function withAppValueNoJit<T>(functionName: string, use: (hookValue: unknown) => T): T {
  const spec = APP_VALUE_RETURN_TYPES[functionName];
  if (!spec) throw new Error(`Unknown app value helper: ${functionName}`);
  const appModule = Process.getModuleByName("MASTestApp");
  const method = findTypeMethods(appModule, DECODER_VALUES).find((m) => m.name.startsWith(`${DECODER_VALUES}.${functionName}(`));
  if (!method) throw new Error(`Method ${DECODER_VALUES}.${functionName}() not found`);

  const metadata = swiftMetadata(spec.typeName);
  if (spec.kind === "class") {
    const rawPtr = new NativeFunction(method.address, "pointer", [])();
    const swiftRelease = new NativeFunction(Module.getGlobalExportByName("swift_release"), "void", ["pointer"]);
    try {
      const slot = Memory.alloc(Process.pointerSize).writePointer(rawPtr);
      return use(asInterceptorValue(metadata, slot));
    } finally {
      swiftRelease(rawPtr);
    }
  }
  if (spec.kind === "pointerValue") {
    const rawPtr = new NativeFunction(method.address, "pointer", [])();
    const storage = Memory.alloc(Process.pointerSize).writePointer(rawPtr);
    const instance = ValueInstance.adopt(metadata, storage);
    try {
      return use(asInterceptorValue(metadata, storage));
    } finally {
      instance.dispose();
    }
  }
  if (spec.kind === "data") {
    const [w0, w1] = new NativeFunction(method.address, ["uint64", "uint64"], [])();
    const storage = Memory.alloc(16);
    storage.writeU64(w0);
    storage.add(8).writeU64(w1);
    const instance = ValueInstance.adopt(metadata, storage);
    try {
      return use(asInterceptorValue(metadata, storage));
    } finally {
      instance.dispose();
    }
  }
  const storage = Memory.alloc(Math.max(metadata.typeLayout.stride, Process.pointerSize));
  const listener = Interceptor.attach(method.address, {
    onEnter() {
      (this.context as Arm64CpuContext).x8 = storage;
    },
  });
  Interceptor.flush();
  try {
    new NativeFunction(method.address, "void", [])();
  } finally {
    listener.detach();
    Interceptor.flush();
  }
  const instance = ValueInstance.adopt(metadata, storage);
  try {
    return use(asInterceptorValue(metadata, storage));
  } finally {
    instance.dispose();
  }
}

// Calls a function of MastgTest of the target app for a value the bridge can't write from JS (Data, URL, Set,
// Dictionary, a class instance) and passes `use` what a hook gets for it.
export function withAppValue<T>(functionName: string, use: (hookValue: unknown) => T): T {
  if (!canCompileCModule) return withAppValueNoJit(functionName, use);
  const result = Swift.struct(DECODER_VALUES)!.$call(functionName) as CallResult;
  if (!isSwiftObject(result)) throw new Error(`${DECODER_VALUES}.${functionName}() returned no Swift object`);
  const object = result;
  try {
    const address = object.$kind === "object" ? Memory.alloc(Process.pointerSize).writePointer(object.$handle) : object.$handle;
    return use(asInterceptorValue(metadataOf(object.$type), address));
  } finally {
    object.$dispose();
  }
}

export const decoderFor = (type: string, settings: Partial<DecoderSettings> = {}) =>
  SwiftDecoderResolver.resolveDecoder({ type, settings: { ...DEFAULT_DECODER_SETTINGS, ...settings } });

// Decodes a value written from JS as a hook of the declared `type` does; `metadata` is the type of the value when
// `type` isn't the name of one, e.g. `Int?` or `(code: Int, ratio: Double)`.
export function decode(type: string, value: SwiftValue, settings: Partial<DecoderSettings> = {}, metadata: string | Metadata = type): unknown {
  return withSwiftValue(metadata, value, (hookValue) => decoderFor(type, settings).decode(hookValue).value);
}

export const decodeAppValue = (type: string, functionName: string, settings: Partial<DecoderSettings> = {}): unknown =>
  withAppValue(functionName, (hookValue) => decoderFor(type, settings).decode(hookValue).value);
