import { Decoder } from "../../shared/decoders/baseDecoder";
import type { DecodedValue } from "../../shared/decoders/decodedValue";
import type { DecoderArgValues } from "../../shared/decoders/decoderArgs";
import { countArg, DECODER_ARG_ROLES, logDecodeFailure } from "../../shared/decoders/decoderArgs";
import type { DecoderSettings } from "../../shared/frookySettings";
import { FUNDAMENTAL_TYPE_SIZES, parseNativeFridaType } from "./nativeFridaType";

// Case-sensitive because `uchar` is `unsigned char`; `wchar_t` is excluded because it is UTF-32 on Android and iOS.
const UTF16_UNIT_TYPES = new Set(["char16_t", "jchar", "unichar", "UniChar", "UChar"]);

export function isUtf16PointerType(type: string): boolean {
  const match = type
    .replace(/\b(const|volatile)\b/g, "")
    .trim()
    .match(/^(\w+)\s*\*$/);
  return match !== null && UTF16_UNIT_TYPES.has(match[1]);
}

const isHighSurrogate = (unit: number): boolean => unit >= 0xd800 && unit <= 0xdbff;

function readUnits(input: NativePointer, maxLength: number, length: number | undefined): [units: Uint16Array, truncated: boolean] {
  const limit = length === undefined ? maxLength + 1 : Math.min(length, maxLength);
  const pageSize = Process.pageSize;
  const chunks: Uint16Array[] = [];
  let count = 0;
  while (count < limit) {
    const address = input.add(count * 2);
    const bytesInPage = pageSize - address.and(pageSize - 1).toUInt32();
    // A 2-byte unit at an odd address can span two pages.
    const chunkBytes = Math.min((limit - count) * 2, bytesInPage) & ~1 || 2;
    let raw: ArrayBuffer | null;
    try {
      raw = address.readByteArray(chunkBytes);
    } catch (_) {
      raw = null;
    }
    if (raw === null) break;
    const chunk = new Uint16Array(raw);
    const end = length === undefined ? chunk.indexOf(0) : -1;
    chunks.push(end === -1 ? chunk : chunk.subarray(0, end));
    count += end === -1 ? chunk.length : end;
    if (end !== -1) break;
  }
  const units = chunks.length === 1 ? chunks[0] : concatUnits(chunks, count);
  if (length !== undefined) return [units, length > maxLength];
  const truncated = units.length > maxLength;
  return [truncated ? units.subarray(0, maxLength) : units, truncated];
}

function concatUnits(chunks: Uint16Array[], count: number): Uint16Array {
  const units = new Uint16Array(count);
  let offset = 0;
  for (const chunk of chunks) {
    units.set(chunk, offset);
    offset += chunk.length;
  }
  return units;
}

// A slice counts elements of the pointer's type, which are bytes for e.g. `void *`, and code units for `char16_t *`.
function sliceElementSize(type: string): number {
  const fridaType = parseNativeFridaType(type);
  return typeof fridaType === "object" && fridaType.depth === 1 && FUNDAMENTAL_TYPE_SIZES[fridaType.pointee] === 1 ? 1 : 2;
}

function decodeUtf16String(input: NativePointer, settings: DecoderSettings, args: DecoderArgValues | undefined, elementSize = 2): string | null {
  if (input.isNull()) return null;
  const start = input.add((countArg(args, "offset") ?? 0) * elementSize);
  const length = countArg(args, "length");
  const [units, truncated] = readUnits(start, settings.maxLength, length === undefined ? undefined : Math.floor((length * elementSize) / 2));
  // Drop a trailing high surrogate left by truncation.
  const end = truncated && units.length > 0 && isHighSurrogate(units[units.length - 1]) ? units.length - 1 : units.length;
  let text = "";
  for (let i = 0; i < end; i += 4096) {
    text += String.fromCharCode(...units.subarray(i, Math.min(i + 4096, end)));
  }
  return truncated ? text + "..." : text;
}

export class NativeUtf16Decoder extends Decoder<NativePointer> {
  readonly decoderName = "NativeUtf16Decoder";
  override readonly sliceRoles = DECODER_ARG_ROLES;
  override readonly isTerminatedText = true;
  override readonly description =
    "Decodes a UTF-16 string, e.g. a `const jchar *` of JNI or a `UniChar *` of CoreFoundation, up to a 0 code unit or with a `slice` in code units, or in bytes for a `void *`.";

  public decode(value: NativePointer, args?: DecoderArgValues): DecodedValue {
    let decoded: string | null;
    try {
      decoded = decodeUtf16String(value, this.settings, args, sliceElementSize(this.type));
    } catch (e) {
      logDecodeFailure(`Unable to decode ${this.type}${this.name ? ` '${this.name}'` : ""} as UTF-16`, e);
      decoded = null;
    }
    return { type: this.type, name: this.name, value: decoded };
  }
}
