import type { ByteFormat } from "./frookySettings";

export const HEX_TABLE: readonly string[] = Object.freeze(Array.from({ length: 256 }, (_, i) => (i < 16 ? "0" : "") + i.toString(16)));

function getDecodeBounds(availableLength: number, length: number): [number, string] {
  if (length < 0) {
    throw new RangeError("Length cannot be negative");
  }

  if (availableLength > length) {
    return [length, "..."];
  }
  return [availableLength, ""];
}

// Caps reads to `limit` because each Java array proxy access crosses into the JVM.
export function readBytesLimited(
  array: ArrayLike<number>,
  limit: number,
  start: number = 0,
  end: number = array.length,
): [bytes: Uint8Array, truncated: boolean] {
  const total = Math.max(end - start, 0);
  const readLength = Math.min(total, limit);

  if (readLength === 0) {
    return [new Uint8Array(0), total > limit];
  }

  if (typeof (array as any).withElements === "function") {
    const bytes = (array as any).withElements((elements: NativePointer) => {
      const raw = elements.add(start).readByteArray(readLength);
      return raw !== null ? new Uint8Array(raw) : new Uint8Array(0);
    });
    return [bytes, total > limit];
  }

  const bytes = new Uint8Array(readLength);
  for (let i = 0; i < readLength; i++) {
    bytes[i] = array[start + i];
  }

  return [bytes, total > limit];
}

const PRINTABLE_ASCII = new Uint8Array(128);
for (let b = 32; b <= 126; b++) PRINTABLE_ASCII[b] = 1;
PRINTABLE_ASCII[9] = PRINTABLE_ASCII[10] = PRINTABLE_ASCII[13] = 1;

function isPrintable(byte: number): boolean {
  return byte < 128 && PRINTABLE_ASCII[byte] === 1;
}

// Built into QuickJS, which takes a hundredth of the time of a loop over the bytes. Not every V8 has them.
const builtIn = {
  toHex: (Uint8Array.prototype as { toHex?: (this: Uint8Array) => string }).toHex,
  fromBase64: (Uint8Array as { fromBase64?: (text: string, options: { alphabet: "base64" | "base64url" }) => Uint8Array }).fromBase64,
};

export function toHex(bytes: Uint8Array, length: number = Infinity): string {
  const [lengthToDecode, ellipsis] = getDecodeBounds(bytes.length, length);
  if (builtIn.toHex) return "0x" + builtIn.toHex.call(bytes.subarray(0, lengthToDecode)) + ellipsis;
  let out = "0x";
  let i = 0;
  const end4 = lengthToDecode - 3;
  for (; i < end4; i += 4) {
    out += HEX_TABLE[bytes[i]] + HEX_TABLE[bytes[i + 1]] + HEX_TABLE[bytes[i + 2]] + HEX_TABLE[bytes[i + 3]];
  }
  for (; i < lengthToDecode; i++) {
    out += HEX_TABLE[bytes[i]];
  }
  return out + ellipsis;
}

export function toAscii(bytes: Uint8Array, length: number = Infinity, placeholder: string = "."): string {
  const [lengthToDecode, ellipsis] = getDecodeBounds(bytes.length, length);
  const asciiArray = new Array(lengthToDecode);

  for (let i = 0; i < lengthToDecode; i++) {
    const byte = bytes[i];
    asciiArray[i] = isPrintable(byte) ? String.fromCharCode(byte) : placeholder;
  }

  return asciiArray.join("") + ellipsis;
}

export function trimIncompleteUtf8Tail(bytes: Uint8Array): Uint8Array {
  for (let i = bytes.length - 1; i >= Math.max(0, bytes.length - 4); i--) {
    const byte = bytes[i];
    if ((byte & 0xc0) === 0x80) continue;
    const sequenceLength = byte >= 0xc2 && byte <= 0xdf ? 2 : byte >= 0xe0 && byte <= 0xef ? 3 : byte >= 0xf0 && byte <= 0xf4 ? 4 : 1;
    return i + sequenceLength > bytes.length ? bytes.subarray(0, i) : bytes;
  }
  return bytes;
}

// Byte by byte, so bytes from 0x80 on become the Latin-1 characters of the same value.
function latin1BytesToString(bytes: Uint8Array): string {
  return stringOfCharCodes(bytes);
}

const NON_PRINTABLE_ASCII = /[^\t\n\r -~]/;

// JS engines limit the number of arguments of a call (QuickJS: 65534).
const MAX_CHAR_CODES_PER_CALL = 4096;

function stringOfCharCodes(units: ArrayLike<number> & { slice(start: number, end: number): ArrayLike<number> }): string {
  if (units.length <= MAX_CHAR_CODES_PER_CALL) return String.fromCharCode.apply(null, units as number[]);
  let text = "";
  for (let start = 0; start < units.length; start += MAX_CHAR_CODES_PER_CALL) {
    text += String.fromCharCode.apply(null, units.slice(start, start + MAX_CHAR_CODES_PER_CALL) as number[]);
  }
  return text;
}

// Null if the bytes aren't UTF-8, e.g. with overlong encodings or surrogates, or if `onlyPrintable` and a character isn't
// printable. The bytes before `asciiLength` are known to be ASCII.
function decodeUtf8(bytes: Uint8Array, onlyPrintable = false, asciiLength = 0): string | null {
  const n = bytes.length;
  const units: number[] = Array.from(bytes.subarray(0, asciiLength));
  let i = asciiLength;
  while (i < n) {
    const b1 = bytes[i];
    if (b1 < 0x80) {
      if (onlyPrintable && !PRINTABLE_ASCII[b1]) return null;
      units.push(b1);
      i++;
    } else if (b1 >= 0xc2 && b1 <= 0xdf) {
      if (i + 1 >= n) return null;
      const b2 = bytes[i + 1];
      if ((b2 & 0xc0) !== 0x80) return null;
      const codePoint = ((b1 & 0x1f) << 6) | (b2 & 0x3f);
      if (onlyPrintable && codePoint <= 0x9f) return null;
      units.push(codePoint);
      i += 2;
    } else if ((b1 & 0xf0) === 0xe0) {
      if (i + 2 >= n) return null;
      const b2 = bytes[i + 1];
      const b3 = bytes[i + 2];
      if ((b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) return null;
      const codePoint = ((b1 & 0x0f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
      if (codePoint < 0x800 || (codePoint >= 0xd800 && codePoint <= 0xdfff)) return null;
      units.push(codePoint);
      i += 3;
    } else if (b1 >= 0xf0 && b1 <= 0xf4) {
      if (i + 3 >= n) return null;
      const b2 = bytes[i + 1];
      const b3 = bytes[i + 2];
      const b4 = bytes[i + 3];
      if ((b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80 || (b4 & 0xc0) !== 0x80) return null;
      const codePoint = ((b1 & 0x07) << 18) | ((b2 & 0x3f) << 12) | ((b3 & 0x3f) << 6) | (b4 & 0x3f);
      if (codePoint < 0x10000 || codePoint > 0x10ffff) return null;
      const surrogates = codePoint - 0x10000;
      units.push(0xd800 | (surrogates >> 10), 0xdc00 | (surrogates & 0x3ff));
      i += 4;
    } else {
      return null;
    }
  }
  return stringOfCharCodes(units);
}

// Null if a character isn't printable or the bytes aren't UTF-8.
export function tryUtf8Text(bytes: Uint8Array): string | null {
  if (bytes.length === 0) return "";
  if (bytes[0] < 0x80 && !PRINTABLE_ASCII[bytes[0]]) return null;

  // As in `bytesToString()`, most bytes are printable ASCII.
  const text = latin1BytesToString(bytes);
  const asciiLength = text.search(NON_PRINTABLE_ASCII);
  if (asciiLength === -1) return text;
  if (bytes[asciiLength] < 0x80) return null;
  return decodeUtf8(bytes, true, asciiLength);
}

export function formatBytes(bytes: Uint8Array, byteFormat: ByteFormat = "auto", truncated: boolean = false): string {
  const suffix = truncated ? "..." : "";
  if (byteFormat === "hex") {
    return toHex(bytes) + suffix;
  }
  const textSlice = truncated ? trimIncompleteUtf8Tail(bytes) : bytes;
  if (byteFormat === "string") {
    return bytesToString(textSlice) + suffix;
  }
  return (tryUtf8Text(textSlice) ?? toHex(bytes)) + suffix;
}

export function bytesToString(bytes: Uint8Array): string {
  // Engine built-ins take a tenth of the time of a loop over the bytes under QuickJS.
  const text = latin1BytesToString(bytes);
  if (!NON_PRINTABLE_ASCII.test(text)) return text;
  const hasMultiByteChars = bytes.some((byte) => byte >= 0x80);
  return (hasMultiByteChars ? decodeUtf8(bytes) : null) ?? toAscii(bytes);
}

const BASE64_LOOKUP = new Int8Array(128).fill(-1);
"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789".split("").forEach((c, i) => (BASE64_LOOKUP[c.charCodeAt(0)] = i));
BASE64_LOOKUP[0x2b] = BASE64_LOOKUP[0x2d] = 62; // `+`, URL-safe `-`
BASE64_LOOKUP[0x2f] = BASE64_LOOKUP[0x5f] = 63; // `/`, URL-safe `_`

// Decodes standard (RFC 4648 §4) or URL-safe (§5) base64, rejecting mixed alphabets.
export function base64ToBytes(base64: string): Uint8Array {
  const clean = base64.replace(/\s+/g, "");
  if (builtIn.fromBase64) {
    try {
      return builtIn.fromBase64.call(Uint8Array, clean, { alphabet: /[-_]/.test(clean) ? "base64url" : "base64" });
    } catch {
      // The code below says what is wrong with the text.
    }
  }
  const padding = clean.length - clean.replace(/=+$/, "").length;
  if (padding > 2 || (padding > 0 && clean.length % 4 !== 0)) {
    throw new Error("Invalid base64 padding");
  }
  const dataLength = clean.length - padding;
  if (dataLength % 4 === 1) {
    throw new Error("Invalid base64 string length");
  }

  const out = new Uint8Array(Math.floor((dataLength * 3) / 4));
  let outIdx = 0;
  let buffer = 0;
  let bits = 0;
  let standard = false;
  let urlSafe = false;
  for (let i = 0; i < dataLength; i++) {
    const code = clean.charCodeAt(i);
    const value = code < 128 ? BASE64_LOOKUP[code] : -1;
    if (value < 0) {
      throw new Error(`Invalid base64 character ${JSON.stringify(clean[i])}`);
    }
    if (code === 0x2b || code === 0x2f) standard = true;
    else if (code === 0x2d || code === 0x5f) urlSafe = true;

    buffer = ((buffer << 6) | value) & 0xffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[outIdx++] = (buffer >> bits) & 0xff;
    }
  }
  if (standard && urlSafe) {
    throw new Error("Invalid base64: mixes the standard and URL-safe alphabets");
  }
  return out;
}

// Doubled (8 instead of 4 per 3 bytes) to allow for whitespace such as MIME line breaks.
export function base64ReadLimit(maxLength: number): number {
  return Math.ceil((maxLength + 1) / 3) * 8;
}

export function decodeBase64Value(encoded: string, maxLength: number, inputTruncated: boolean = false): string {
  let clean = encoded.replace(/\s+/g, "");
  if (inputTruncated) clean = clean.slice(0, clean.length - (clean.length % 4));
  const bytes = base64ToBytes(clean);
  const truncated = inputTruncated || bytes.length > maxLength;
  const shown = bytes.subarray(0, Math.min(bytes.length, maxLength));
  return formatBytes(shown, "auto", truncated);
}
