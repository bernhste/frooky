// Names of the values of an integer, for the constants and bitmask decoders of both platforms.

// Constant names and values. A preset can also have an enum field inside the flags, e.g. the access mode
// `O_RDONLY`/`O_WRONLY`/`O_RDWR` in the lowest two bits of the `open` flags.
export type ConstantSet = {
  constants: Record<string, number>;
  enumMask?: number;
  enumConstants?: Record<string, number>;
};

// 64 bits as unsigned 32-bit halves, so the hot path needs no UInt64 operations
type Bits = { lo: number; hi: number };

type Flag = Bits & { name: string; order: number };

// A ConstantSet prepared for decodeBitmask(), see compileConstantSet()
type CompiledConstantSet = {
  // flags with more bits first, then in declaration order
  flags: Flag[];
  zeroName?: string;
  enumMask?: Bits;
  enumNames?: Map<number, string>;
};

const TWO_POW_32 = 2 ** 32;

// a non-negative safe integer, e.g. a constant or a mask
const numberBits = (n: number): Bits => ({ lo: n >>> 0, hi: Math.floor(n / TWO_POW_32) >>> 0 });

const uint64Bits = (n: UInt64): Bits => ({ lo: n.and(0xffffffff).toNumber(), hi: n.shr(32).toNumber() });

function popcount32(n: number): number {
  n = n - ((n >>> 1) & 0x55555555);
  n = (n & 0x33333333) + ((n >>> 2) & 0x33333333);
  return Math.imul((n + (n >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
}

// The name of each value as a string, the first one declared if several constants have it. A number and a decimal
// string of the same value find the same name.
function nameByValue(constants: Record<string, number>): Map<string, string> {
  const names = new Map<string, string>();
  for (const [name, value] of Object.entries(constants)) {
    const key = String(value);
    if (!names.has(key)) names.set(key, name);
  }
  return names;
}

// Compiled once per constants object: decoders and presets keep theirs for their lifetime
const nameCache = new WeakMap<Record<string, number>, Map<string, string>>();
const setCache = new WeakMap<ConstantSet, CompiledConstantSet>();

function compileConstantSet(set: ConstantSet): CompiledConstantSet {
  const entries = Object.entries(set.constants);
  const flags = entries
    .filter(([, value]) => value > 0)
    .map(([name, value], order) => ({ name, order, ...numberBits(value) }))
    .map((flag) => ({ flag, count: popcount32(flag.lo) + popcount32(flag.hi) }))
    .sort((a, b) => b.count - a.count || a.flag.order - b.flag.order)
    .map(({ flag }) => flag);
  const compiled: CompiledConstantSet = { flags, zeroName: entries.find(([, value]) => value === 0)?.[0] };
  if (set.enumMask !== undefined && set.enumConstants) {
    compiled.enumMask = numberBits(set.enumMask);
    compiled.enumNames = new Map();
    for (const [name, value] of Object.entries(set.enumConstants)) {
      if (!compiled.enumNames.has(value)) compiled.enumNames.set(value, name);
    }
  }
  return compiled;
}

// The name of the constant with exactly this value, or the value itself if there is none.
export function decodeConstant(value: number | string, constants: Record<string, number>): string | number {
  let names = nameCache.get(constants);
  if (!names) {
    names = nameByValue(constants);
    nameCache.set(constants, names);
  }
  return names.get(String(value)) ?? value;
}

// The names of the constants whose bits are all set, e.g. `["O_WRONLY", "O_CREAT"]`. Constants with more bits
// are matched first and use up their bits, so `O_SYNC` (which includes `O_DSYNC`) isn't also shown as `O_DSYNC`.
// Bits no constant matches are added as one hex string. A constant of 0 is only shown if no bit is set.
export function decodeBitmask(bits: UInt64, set: ConstantSet): string[] {
  let compiled = setCache.get(set);
  if (!compiled) {
    compiled = compileConstantSet(set);
    setCache.set(set, compiled);
  }
  const names: string[] = [];
  let { lo, hi } = uint64Bits(bits);
  const { enumMask, enumNames } = compiled;
  if (enumMask && enumNames) {
    const field = ((lo & enumMask.lo) >>> 0) + ((hi & enumMask.hi) >>> 0) * TWO_POW_32;
    const name = enumNames.get(field);
    if (name !== undefined) {
      names.push(name);
      lo = (lo & ~enumMask.lo) >>> 0;
      hi = (hi & ~enumMask.hi) >>> 0;
    }
  }

  const matched: Flag[] = [];
  for (const flag of compiled.flags) {
    if ((lo & flag.lo) >>> 0 === flag.lo && (hi & flag.hi) >>> 0 === flag.hi) {
      matched.push(flag);
      lo = (lo & ~flag.lo) >>> 0;
      hi = (hi & ~flag.hi) >>> 0;
    }
  }
  // in the order the constants are declared, not the order they were matched in
  matched.sort((a, b) => a.order - b.order);
  for (const flag of matched) names.push(flag.name);

  if (lo !== 0 || hi !== 0) {
    names.push(`0x${hi !== 0 ? hi.toString(16) + lo.toString(16).padStart(8, "0") : lo.toString(16)}`);
  } else if (names.length === 0 && compiled.zeroName !== undefined) {
    names.push(compiled.zeroName);
  }
  return names;
}
