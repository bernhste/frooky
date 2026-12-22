import type { Decoder } from "../../shared/decoders/baseDecoder";
import type { Decodable } from "../../shared/decoders/decodable";
import type { DecoderResolver } from "../../shared/decoders/decoderResolver";
import type { NativeBitmaskPresetName, NativeConstantsPresetName, NativeDecoderName } from "../../shared/frookySettings";
import { NativeBase64Decoder } from "./nativeBase64Decoder";
import { NativeConstantsDecoder, NativeBitmaskDecoder } from "./nativeConstantsDecoder";
import { resolvePreset } from "./nativeConstantPresets";
import { NativeFallbackDecoder } from "./nativeFallbackDecoder";
import { NativeFdDecoder } from "./nativeFdDecoder";
import { NativeHexDecoder } from "./nativeHexDecoder";
import { parseNativeFridaType } from "./nativeFridaType";
import { NativeNullTerminatedArrayDecoder, NativeReferenceDecoder } from "./nativeReferenceDecoder";
import { NativeSockaddrDecoder } from "./nativeSockaddrDecoder";
import { NativeStringDecoder } from "./nativeStringDecoder";
import { isUtf16PointerType, NativeUtf16Decoder } from "./nativeUtf16Decoder";
import { NativeValueDecoder } from "./nativeValueDecoder";

type NativeDecoderFactory = (decodable: Decodable) => Decoder<NativePointer>;

// Unknown pointee types (e.g. FILE **) fall back to void * so elements decode as addresses.
const nullTerminatedArray: NativeDecoderFactory = (decodable) => {
  const fridaType = parseNativeFridaType(decodable.type);
  const depth = typeof fridaType === "object" ? fridaType.depth : (decodable.type.match(/\*/g)?.length ?? 1);
  return new NativeNullTerminatedArrayDecoder(decodable, typeof fridaType === "object" ? fridaType : { pointee: "void", depth });
};

function resolveTypeDecoder(decodable: Decodable): Decoder<NativePointer> {
  if (isUtf16PointerType(decodable.type)) {
    return new NativeUtf16Decoder(decodable);
  }
  const nativeFridaType = parseNativeFridaType(decodable.type);
  if (!nativeFridaType) {
    return new NativeFallbackDecoder(decodable);
  }
  if (typeof nativeFridaType === "object") {
    return new NativeReferenceDecoder(decodable, nativeFridaType);
  } else {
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

// The platforms decode the objects they have. Another pointer has no class, and its address already identifies it.
const hashCode: NativeDecoderFactory = (decodable) => {
  throw new Error(
    `decoder 'hashCode' doesn't decode a value of type '${decodable.type}': it takes an object, i.e. a jobject on Android, or an id or a Core Foundation type such as CFTypeRef on iOS`,
  );
};

const CUSTOM_DECODER_REGISTRY: Record<NativeDecoderName, NativeDecoderFactory> = {
  string: (decodable) => new NativeStringDecoder(decodable),
  base64: (decodable) => new NativeBase64Decoder(decodable),
  hex: (decodable) => new NativeHexDecoder(decodable),
  hashCode,
  utf16: (decodable) => new NativeUtf16Decoder(decodable),
  fd: (decodable) => new NativeFdDecoder(decodable),
  sockaddr: (decodable) => new NativeSockaddrDecoder(decodable),
  constant: (decodable) => new NativeConstantsDecoder(decodable),
  bitmask: (decodable) => new NativeBitmaskDecoder(decodable),
  nullTerminatedArray: nullTerminatedArray,
  openFlags: bitmaskPreset("openFlags"),
  mmapProt: bitmaskPreset("mmapProt"),
  mmapFlags: bitmaskPreset("mmapFlags"),
  dlopenFlags: bitmaskPreset("dlopenFlags"),
  socketType: bitmaskPreset("socketType"),
  socketDomain: constantsPreset("socketDomain"),
};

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
