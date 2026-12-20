import { ByteFormat } from "./frookySettings";

export class FilterMismatchError extends Error {
  static readonly INSTANCE = new FilterMismatchError();
}

// Compiled glob pattern using NFA matching (O(pattern * name)); RegExp `.*` backtracks exponentially
// with multiple wildcards.
export interface NamePattern {
  test(name: string): boolean;
}

type PatternToken =
  | { kind: "char"; char: string }
  | { kind: "dot" }
  | { kind: "any" } // .*
  | { kind: "segment" } // [^.]+
  | { kind: "optionalPackages" } // (?:.*\.)?
  | { kind: "packages" } // \.(?:.*\.)?
  | { kind: "dotAny" }; // \..*

// A `.`, or the `$` of a nested class that has a name in Java, e.g. `Outer$Inner` but not `Outer$1`.
function isClassSeparator(name: string, index: number): boolean {
  return name[index] === "." || (name[index] === "$" && /[A-Z]/.test(name[index + 1] ?? ""));
}

// Runs of characters that a matching name contains in this order.
function literalsOf(tokens: PatternToken[]): string[] {
  const literals = [""];
  for (const token of tokens) {
    if (token.kind === "char") literals[literals.length - 1] += token.char;
    else if (literals.at(-1) !== "") literals.push("");
  }
  return literals.filter((literal) => literal !== "");
}

function compilePattern(tokens: PatternToken[]): NamePattern {
  const literals = literalsOf(tokens);
  const start = tokens[0]?.kind === "char" ? literals[0] : "";

  return {
    test(name: string): boolean {
      // Rules out most names with the engine's built-ins: patterns are tested against all classes of an app.
      if (!name.startsWith(start)) return false;
      for (let i = 0, from = 0; i < literals.length; i++) {
        const index = name.indexOf(literals[i], from);
        if (index === -1) return false;
        from = index + literals[i].length;
      }

      const n = name.length;
      let reach = new Uint8Array(n + 1);
      reach[0] = 1;
      for (const token of tokens) {
        const next = new Uint8Array(n + 1);
        let first = -1;
        for (let p = 0; p <= n; p++) {
          if (reach[p]) {
            first = p;
            break;
          }
        }
        if (first === -1) return false;
        switch (token.kind) {
          case "char":
            for (let p = first; p < n; p++) if (reach[p] && name[p] === token.char) next[p + 1] = 1;
            break;
          case "dot":
            for (let p = first; p < n; p++) if (reach[p] && isClassSeparator(name, p)) next[p + 1] = 1;
            break;
          case "any":
            next.fill(1, first);
            break;
          case "segment":
            for (let p = first, open = false; p < n; p++) {
              if (name[p] === ".") open = false;
              else {
                open ||= reach[p] === 1;
                if (open) next[p + 1] = 1;
              }
            }
            break;
          case "packages":
          case "optionalPackages": {
            const from = new Uint8Array(n + 1);
            if (token.kind === "packages") {
              for (let p = first; p < n; p++) if (reach[p] && isClassSeparator(name, p)) from[p + 1] = 1;
            } else from.set(reach);
            let start = -1;
            for (let p = 0; p <= n; p++) {
              if (from[p]) {
                next[p] = 1;
                if (start === -1) start = p;
              }
              if (start !== -1 && p < n && isClassSeparator(name, p)) next[p + 1] = 1;
            }
            break;
          }
          case "dotAny":
            for (let p = first; p < n; p++) {
              if (reach[p] && isClassSeparator(name, p)) {
                next.fill(1, p + 1);
                break;
              }
            }
            break;
        }
        reach = next;
      }
      return reach[n] === 1;
    },
  };
}

// `*` matches one dot-separated segment; `**` matches across package segments (including none). A `.` also separates nested classes.
export function compileClassPattern(pattern: string): NamePattern {
  const marked = pattern
    .replace(/\.\*{2,}\./g, "\0packages\0")
    .replace(/^\*{2,}\./g, "\0optionalPackages\0")
    .replace(/\.\*{2,}$/g, "\0dotAny\0")
    .replace(/\*{2,}/g, "\0any\0")
    .replace(/\*/g, "\0segment\0");
  const tokens: PatternToken[] = [];
  marked.split("\0").forEach((part, i) => {
    if (i % 2 === 1) tokens.push({ kind: part as Exclude<PatternToken["kind"], "char"> });
    else for (const char of part) tokens.push(char === "." ? { kind: "dot" } : { kind: "char", char });
  });
  return compilePattern(tokens);
}

export function compileNamePattern(pattern: string): NamePattern {
  const tokens: PatternToken[] = [];
  for (const char of pattern.replace(/\*+/g, "*")) tokens.push(char === "*" ? { kind: "any" } : { kind: "char", char });
  return compilePattern(tokens);
}

// Uses defineProperty so app-supplied keys like `__proto__` cannot mutate the prototype,
// and suffixes duplicate keys (`key #2`) to avoid dropping entries.
export function addEntry(target: Record<string, unknown>, key: string, value: unknown): void {
  let unique = key;
  for (let n = 2; Object.prototype.hasOwnProperty.call(target, unique); n++) unique = `${key} #${n}`;
  Object.defineProperty(target, unique, { value, writable: true, enumerable: true, configurable: true });
}

export function stableStringify(value: unknown): string {
  return JSON.stringify(value, (_key, val) =>
    val && typeof val === "object" && !Array.isArray(val)
      ? Object.fromEntries(
          Object.keys(val)
            .sort()
            .map((k) => [k, val[k]]),
        )
      : val,
  );
}

const HEX_TABLE: readonly string[] = Object.freeze(Array.from({ length: 256 }, (_, i) => (i < 16 ? "0" : "") + i.toString(16)));

function randomUuid(): string {
  const r0 = (Math.random() * 0x100000000) >>> 0;
  const r1 = (Math.random() * 0x100000000) >>> 0;
  const r2 = (Math.random() * 0x100000000) >>> 0;
  const r3 = (Math.random() * 0x100000000) >>> 0;

  return (
    HEX_TABLE[r0 & 0xff] +
    HEX_TABLE[(r0 >>> 8) & 0xff] +
    HEX_TABLE[(r0 >>> 16) & 0xff] +
    HEX_TABLE[(r0 >>> 24) & 0xff] +
    "-" +
    HEX_TABLE[r1 & 0xff] +
    HEX_TABLE[(r1 >>> 8) & 0xff] +
    "-" +
    HEX_TABLE[((r1 >>> 16) & 0x0f) | 0x40] + // RFC 4122 version 4
    HEX_TABLE[(r1 >>> 24) & 0xff] +
    "-" +
    HEX_TABLE[(r2 & 0x3f) | 0x80] + // RFC 4122 variant 1
    HEX_TABLE[(r2 >>> 8) & 0xff] +
    "-" +
    HEX_TABLE[(r2 >>> 16) & 0xff] +
    HEX_TABLE[(r2 >>> 24) & 0xff] +
    HEX_TABLE[r3 & 0xff] +
    HEX_TABLE[(r3 >>> 8) & 0xff] +
    HEX_TABLE[(r3 >>> 16) & 0xff] +
    HEX_TABLE[(r3 >>> 24) & 0xff]
  );
}

// Only the last 12 digits differ between the IDs of an agent: 4 random numbers per event take a tenth of a hook's time.
const ID_PREFIX = randomUuid().slice(0, 24);
let nextIdSuffix = Math.floor(Math.random() * 2 ** 47);

export function nextEventNumber(): number {
  return nextIdSuffix++;
}

// A valid UUIDv4.
export function formatEventId(eventNumber: number): string {
  return ID_PREFIX + eventNumber.toString(16).padStart(12, "0");
}

let cachedSecond = NaN;
let cachedSecondText = "";

export function isoTimestamp(milliseconds: number): string {
  const second = Math.floor(milliseconds / 1000);
  if (second !== cachedSecond) {
    cachedSecond = second;
    cachedSecondText = new Date(second * 1000).toISOString().slice(0, -4);
  }
  return `${cachedSecondText}${String(milliseconds - second * 1000).padStart(3, "0")}Z`;
}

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

function isValidUtf8(bytes: Uint8Array): boolean {
  let i = 0;
  while (i < bytes.length) {
    const byte1 = bytes[i];
    let extraBytes: number;
    let codePoint: number;
    let minCodePoint: number;

    if (byte1 <= 0x7f) {
      i += 1;
      continue;
    } else if ((byte1 & 0xe0) === 0xc0) {
      extraBytes = 1;
      codePoint = byte1 & 0x1f;
      minCodePoint = 0x80;
    } else if ((byte1 & 0xf0) === 0xe0) {
      extraBytes = 2;
      codePoint = byte1 & 0x0f;
      minCodePoint = 0x800;
    } else if ((byte1 & 0xf8) === 0xf0) {
      extraBytes = 3;
      codePoint = byte1 & 0x07;
      minCodePoint = 0x10000;
    } else {
      return false;
    }

    if (i + extraBytes >= bytes.length) {
      return false;
    }

    for (let j = 1; j <= extraBytes; j++) {
      const continuationByte = bytes[i + j];
      if ((continuationByte & 0xc0) !== 0x80) {
        return false;
      }
      codePoint = (codePoint << 6) | (continuationByte & 0x3f);
    }

    // Reject overlong encodings and UTF-16 surrogate halves.
    if (codePoint < minCodePoint || (codePoint >= 0xd800 && codePoint <= 0xdfff) || codePoint > 0x10ffff) {
      return false;
    }

    i += extraBytes + 1;
  }
  return true;
}

// Caller must validate `bytes` with isValidUtf8(); `length` counts code points.
export function toUtf8(bytes: Uint8Array, length: number = Infinity): string {
  const codePoints: number[] = [];
  let i = 0;
  while (i < bytes.length) {
    const byte1 = bytes[i];
    if (byte1 <= 0x7f) {
      codePoints.push(byte1);
      i += 1;
    } else if ((byte1 & 0xe0) === 0xc0) {
      codePoints.push(((byte1 & 0x1f) << 6) | (bytes[i + 1] & 0x3f));
      i += 2;
    } else if ((byte1 & 0xf0) === 0xe0) {
      codePoints.push(((byte1 & 0x0f) << 12) | ((bytes[i + 1] & 0x3f) << 6) | (bytes[i + 2] & 0x3f));
      i += 3;
    } else {
      codePoints.push(((byte1 & 0x07) << 18) | ((bytes[i + 1] & 0x3f) << 12) | ((bytes[i + 2] & 0x3f) << 6) | (bytes[i + 3] & 0x3f));
      i += 4;
    }
  }

  const [lengthToDecode, ellipsis] = getDecodeBounds(codePoints.length, length);
  // Process in chunks to stay under the JS engine argument count limit (65534).
  let text = "";
  for (let start = 0; start < lengthToDecode; start += 4096) {
    text += String.fromCodePoint(...codePoints.slice(start, Math.min(start + 4096, lengthToDecode)));
  }
  return text + ellipsis;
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
  const len = bytes.length;
  if (len <= 4096) return String.fromCharCode.apply(null, bytes as unknown as number[]);
  let out = "";
  for (let start = 0; start < len; start += 4096) {
    out += String.fromCharCode.apply(null, bytes.subarray(start, Math.min(start + 4096, len)) as unknown as number[]);
  }
  return out;
}

const NON_PRINTABLE_ASCII = /[^\t\n\r -~]/;

// Null if a character isn't printable or the bytes aren't UTF-8.
export function tryUtf8Text(bytes: Uint8Array): string | null {
  const n = bytes.length;
  if (n === 0) return "";
  const b0 = bytes[0];
  if (b0 < 0x80 && !PRINTABLE_ASCII[b0]) return null;

  // As in `bytesToString()`, most bytes are printable ASCII.
  const text = latin1BytesToString(bytes);
  let i = text.search(NON_PRINTABLE_ASCII);
  if (i === -1) return text;
  if (bytes[i] < 0x80) return null;

  const units: number[] = Array.from(bytes.subarray(0, i));
  while (i < n) {
    const b1 = bytes[i];
    if (b1 < 0x80) {
      if (!PRINTABLE_ASCII[b1]) return null;
      units.push(b1);
      i++;
    } else if (b1 >= 0xc2 && b1 <= 0xdf) {
      if (i + 1 >= n) return null;
      const b2 = bytes[i + 1];
      if ((b2 & 0xc0) !== 0x80) return null;
      const cp = ((b1 & 0x1f) << 6) | (b2 & 0x3f);
      if (cp <= 0x9f) return null;
      units.push(cp);
      i += 2;
    } else if ((b1 & 0xf0) === 0xe0) {
      if (i + 2 >= n) return null;
      const b2 = bytes[i + 1];
      const b3 = bytes[i + 2];
      if ((b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) return null;
      const cp = ((b1 & 0x0f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
      if (cp < 0x800 || (cp >= 0xd800 && cp <= 0xdfff)) return null;
      units.push(cp);
      i += 3;
    } else if (b1 >= 0xf0 && b1 <= 0xf4) {
      if (i + 3 >= n) return null;
      const b2 = bytes[i + 1];
      const b3 = bytes[i + 2];
      const b4 = bytes[i + 3];
      if ((b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80 || (b4 & 0xc0) !== 0x80) return null;
      const cp = ((b1 & 0x07) << 18) | ((b2 & 0x3f) << 12) | ((b3 & 0x3f) << 6) | (b4 & 0x3f);
      if (cp < 0x10000 || cp > 0x10ffff) return null;
      const u = cp - 0x10000;
      units.push(0xd800 | (u >> 10), 0xdc00 | (u & 0x3ff));
      i += 4;
    } else {
      return null;
    }
  }
  if (units.length <= 4096) return String.fromCharCode.apply(null, units);
  let out = "";
  for (let start = 0; start < units.length; start += 4096) {
    out += String.fromCharCode.apply(null, units.slice(start, Math.min(start + 4096, units.length)));
  }
  return out;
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

export function formatHashCode(hashCode: number): string {
  return (hashCode >>> 0).toString(16);
}

// Matches Java's Long.hashCode() (upper and lower 32 bits XORed).
export function addressHashCode(address: NativePointer): string {
  return formatHashCode(address.and(0xffffffff).toUInt32() ^ address.shr(32).toUInt32());
}

export function truncateString(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let end = limit;
  const lastCode = text.charCodeAt(end - 1);
  // Drop a dangling high surrogate so the truncated string stays valid UTF-16.
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) end--;
  return text.slice(0, end) + "...";
}

export function bytesToString(bytes: Uint8Array): string {
  // Engine built-ins take a tenth of the time of a loop over the bytes under QuickJS.
  const text = latin1BytesToString(bytes);
  if (!NON_PRINTABLE_ASCII.test(text)) return text;
  const hasMultiByteChars = bytes.some((byte) => byte >= 0x80);
  return hasMultiByteChars && isValidUtf8(bytes) ? toUtf8(bytes) : toAscii(bytes);
}

export function sleepMilliseconds(milliSeconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliSeconds));
}

export function previewValue(value: unknown, maxLength: number = 200): string {
  let text: string;
  try {
    text = JSON.stringify(value) ?? String(value);
  } catch {
    text = String(value);
  }
  return text.length > maxLength ? `${text.slice(0, maxLength)}... (${text.length} chars)` : text;
}

export function plural(count: number, noun: string, pluralNoun: string = `${noun}s`): string {
  return `${count} ${count === 1 ? noun : pluralNoun}`;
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

export function fromSource(source?: string): string {
  return source ? ` (${source})` : "";
}
