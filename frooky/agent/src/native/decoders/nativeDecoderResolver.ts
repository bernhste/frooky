import { Decoder } from "../../shared/decoders/baseDecoder";
import { Decodable } from "../../shared/decoders/decodable";
import { DecoderResolver } from "../../shared/decoders/decoderResolver";
import { NativeBitmaskPresetName, NativeConstantsPresetName, NativeDecoderName } from "../../shared/frookySettings";
import { NativeBase64Decoder } from "./nativeBase64Decoder";
import { NativeConstantsDecoder, NativeBitmaskDecoder } from "./nativeConstantsDecoder";
import { resolvePreset } from "./nativeConstantPresets";
import { NativeErrnoDecoder } from "./nativeErrnoDecoder";
import { NativeFallbackDecoder } from "./nativeFallbackDecoder";
import { NativeFdDecoder } from "./nativeFdDecoder";
import { NativeHexDecoder } from "./nativeHexDecoder";
import { parseNativeFridaType } from "./nativeFridaType";
import { NativeNullTerminatedArrayDecoder, NativeReferenceDecoder } from "./nativeReferenceDecoder";
import { NativeStringDecoder } from "./nativeStringDecoder";
import { isUtf16PointerType, NativeUtf16Decoder } from "./nativeUtf16Decoder";
import { NativeValueDecoder } from "./nativeValueDecoder";

type NativeDecoderFactory = (decodable: Decodable) => Decoder<NativePointer>;

// `decoder: nullTerminatedArray` on a type that is no pointer to a fundamental type, e.g. `FILE **`, reads its
// elements as `void *`, so they are shown as addresses
const nullTerminatedArray: NativeDecoderFactory = (decodable) => {
  const fridaType = parseNativeFridaType(decodable.type);
  const depth = typeof fridaType === "object" ? fridaType.depth : (decodable.type.match(/\*/g)?.length ?? 1);
  return new NativeNullTerminatedArrayDecoder(decodable, typeof fridaType === "object" ? fridaType : { pointee: "void", depth });
};

// The default decoder of a declared type
function resolveTypeDecoder(decodable: Decodable): Decoder<NativePointer> {
  if (isUtf16PointerType(decodable.type)) {
    return new NativeUtf16Decoder(decodable);
  }
  const nativeFridaType = parseNativeFridaType(decodable.type);
  if (!nativeFridaType) {
    // unknown type, e.g. a struct pointer
    return new NativeFallbackDecoder(decodable);
  }
  if (typeof nativeFridaType === "object") {
    // e.g. `char*`
    return new NativeReferenceDecoder(decodable, nativeFridaType);
  } else {
    // e.g. `int`; the output keeps the declared type name, not the Frida type
    return new NativeValueDecoder(decodable, nativeFridaType);
  }
}

const bitmaskPreset =
  (name: NativeBitmaskPresetName): NativeDecoderFactory =>
  (decodable) =>
    new NativeBitmaskDecoder(decodable, resolvePreset(name) ?? null);
const constantsPreset =
  (name: NativeConstantsPresetName): NativeDecoderFactory =>
  (decodable) =>
    new NativeConstantsDecoder(decodable, resolvePreset(name) ?? null);

const CUSTOM_DECODER_REGISTRY: Record<NativeDecoderName, NativeDecoderFactory> = {
  string: (decodable) => new NativeStringDecoder(decodable),
  base64: (decodable) => new NativeBase64Decoder(decodable),
  hex: (decodable) => new NativeHexDecoder(decodable),
  utf16: (decodable) => new NativeUtf16Decoder(decodable),
  errno: (decodable) => new NativeErrnoDecoder(decodable, resolveTypeDecoder(decodable)),
  fd: (decodable) => new NativeFdDecoder(decodable),
  constants: (decodable) => new NativeConstantsDecoder(decodable),
  bitmask: (decodable) => new NativeBitmaskDecoder(decodable),
  nullTerminatedArray: nullTerminatedArray,
  openFlags: bitmaskPreset("openFlags"),
  mmapProt: bitmaskPreset("mmapProt"),
  mmapFlags: bitmaskPreset("mmapFlags"),
  dlopenFlags: bitmaskPreset("dlopenFlags"),
  socketType: bitmaskPreset("socketType"),
  socketDomain: constantsPreset("socketDomain"),
};

// Picks the decoder of a value: the custom decoder from its settings, else by its declared type.
export const NativeDecoderResolver: DecoderResolver<NativePointer> = {
  resolveDecoder(decodable: Decodable): Decoder<NativePointer> {
    if (decodable.settings.decoder) {
      const createCustomDecoder = CUSTOM_DECODER_REGISTRY[decodable.settings.decoder as NativeDecoderName];
      if (!createCustomDecoder) {
        throw new Error(`Unknown custom decoder: "${decodable.settings.decoder}"`);
      }
      return createCustomDecoder(decodable);
    }
    return resolveTypeDecoder(decodable);
  },
};
