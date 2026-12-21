import { HEX_TABLE } from "../bytes";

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
