import { NativeDecoderResolver } from "../native/decoders/nativeDecoderResolver";
import { Decoder } from "../shared/decoders/baseDecoder";
import type { Decodable } from "../shared/decoders/decodable";
import type { DecodedValue } from "../shared/decoders/decodedValue";
import type { DecoderResolver } from "../shared/decoders/decoderResolver";
import { ObjcDecoderResolver } from "./objc/decoders/objcDecoderResolver";
import { isTaggedPointer } from "./objc/decoders/objcObjectDecoder";

const CORE_FOUNDATION_TYPE = /^(?:const )?((?:CF|Sec)\w+Ref)(?: ?(\*))?$/;
const OBJC_POINTER_TYPES = new Set(["id", "Class", "SEL", "IMP"]);

// Pointers without a `*` in their name.
export const isIosPointerType = (type: string): boolean => CORE_FOUNDATION_TYPE.test(type.trim()) || OBJC_POINTER_TYPES.has(type.trim());

let mallocSize: NativeFunction<number | UInt64, [NativePointer]> | null = null;

// A function that fails can leave an out parameter as it was, e.g. uninitialized. Reading the class of something that
// is no object would crash the app.
function isObject(address: NativePointer): boolean {
  if (isTaggedPointer(address)) return true;
  mallocSize ??= new NativeFunction(Module.getGlobalExportByName("malloc_size"), "size_t", ["pointer"]);
  return Number(mallocSize(address)) > 0;
}

// Core Foundation objects are Objective-C objects at runtime, e.g. a CFDictionaryRef is an NSDictionary.
class CoreFoundationDecoder extends Decoder<NativePointer> {
  readonly decoderName: string;
  override readonly description: string | undefined;

  constructor(
    decodable: Decodable,
    private readonly objcDecoder: Decoder<NativePointer>,
    private readonly isPointer: boolean,
  ) {
    super(decodable);
    this.decoderName = objcDecoder.decoderName;
    this.description = objcDecoder.description;
  }

  decode(value: NativePointer): DecodedValue {
    const object = this.isPointer && !value.isNull() ? value.readPointer() : null;
    if (object && !object.isNull() && !isObject(object)) return { type: this.type, name: this.name, value: object.toString() };
    return { ...this.objcDecoder.decode(value), type: this.type };
  }
}

export const IosNativeDecoderResolver: DecoderResolver<NativePointer> = {
  resolveDecoder(decodable: Decodable): Decoder<NativePointer> {
    const match = CORE_FOUNDATION_TYPE.exec(decodable.type.trim());
    if (!match) {
      const isObjectId = decodable.settings.decoder === "hashCode" && decodable.type.trim() === "id";
      return (isObjectId ? ObjcDecoderResolver : NativeDecoderResolver).resolveDecoder(decodable);
    }
    const [, name, pointer] = match;
    const objcType = pointer ? "id *" : name === "CFTypeRef" ? "id" : "NSObject *";
    return new CoreFoundationDecoder(decodable, ObjcDecoderResolver.resolveDecoder({ ...decodable, type: objcType }), pointer !== undefined);
  },
};
