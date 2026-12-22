import type { CrashHookLookup } from "../shared/crashReporter";
import type { HookKind } from "../shared/hook/hook";
import { hookedAddresses } from "./hookedAddresses";
import { moduleRegistry } from "./moduleRegistry";

// Maximum bytes Interceptor overwrites at a hooked entry (absolute jump on x86_64/arm64).
export const INTERCEPTOR_PATCH_BYTES = 16;

export type HookedCodeRange = { start: NativePointer; size: number };

export type HookedCode = {
  description: string;
  address: NativePointer;
  module?: Module | null;
  ranges: HookedCodeRange[];
};

type AddressRange = { start: NativePointer; end: NativePointer };

type Entry = {
  description: string;
  address: NativePointer;
  module: Module | null;
  moduleRange?: AddressRange;
  ranges: AddressRange[];
  outsideRanges: AddressRange[];
  functionName?: string | null;
};

type HookedModule = { range: AddressRange; hooks: number };

function contains(range: AddressRange, address: NativePointer): boolean {
  return address.compare(range.start) >= 0 && address.compare(range.end) < 0;
}

function toRange(start: NativePointer, size: number): AddressRange {
  const stripped = start.strip();
  return { start: stripped, end: stripped.add(size) };
}

function functionName(symbol: DebugSymbol): string | null {
  return symbol.name === null || symbol.name.startsWith("0x") ? null : symbol.name.replace(/\+0x[0-9a-f]+$/, "");
}

export class HookedCodeIndex<THook extends object> implements CrashHookLookup {
  private readonly entries = new Map<THook, Entry>();
  private readonly modules = new Map<string, HookedModule>();
  private readonly moduleRanges: AddressRange[] = [];
  private readonly outsideRanges: AddressRange[] = [];

  constructor(private readonly kind?: HookKind) {}

  has(hook: THook): boolean {
    return this.entries.has(hook);
  }

  add(hook: THook, code: HookedCode): void {
    this.delete(hook);
    const module = code.module !== undefined ? code.module : moduleRegistry.findByAddress(code.address.strip());
    let moduleRange: AddressRange | undefined;
    if (module !== null) {
      const key = module.base.toString();
      const hookedModule = this.modules.get(key) ?? { range: toRange(module.base, module.size), hooks: 0 };
      if (hookedModule.hooks++ === 0) {
        this.modules.set(key, hookedModule);
        this.moduleRanges.push(hookedModule.range);
      }
      moduleRange = hookedModule.range;
    }
    const ranges = code.ranges.map(({ start, size }) => toRange(start, size));
    const outsideRanges = ranges.filter((range) => moduleRange === undefined || !contains(moduleRange, range.start));
    this.outsideRanges.push(...outsideRanges);
    this.entries.set(hook, { description: code.description, address: code.address.strip(), module, moduleRange, ranges, outsideRanges });
    if (this.kind) hookedAddresses.add(this.kind, hook, code.address, code.description);
  }

  delete(hook: THook): void {
    const entry = this.entries.get(hook);
    if (!entry) return;
    this.entries.delete(hook);
    if (this.kind) hookedAddresses.delete(hook);
    for (const range of entry.outsideRanges) this.outsideRanges.splice(this.outsideRanges.indexOf(range), 1);
    if (entry.module === null) return;
    const key = entry.module.base.toString();
    const hookedModule = this.modules.get(key)!;
    if (--hookedModule.hooks > 0) return;
    this.modules.delete(key);
    this.moduleRanges.splice(this.moduleRanges.indexOf(hookedModule.range), 1);
  }

  // Runs in the signal handler for every native exception: keep allocation-free with indexed loops and address comparisons only.
  isInHookedCode(address: NativePointer): boolean {
    const moduleRanges = this.moduleRanges;
    for (let i = 0; i < moduleRanges.length; i++) {
      if (contains(moduleRanges[i], address)) return true;
    }
    const outsideRanges = this.outsideRanges;
    for (let i = 0; i < outsideRanges.length; i++) {
      if (contains(outsideRanges[i], address)) return true;
    }
    return false;
  }

  describeHooksInModulesOf(addresses: NativePointer[]): string[] {
    const descriptions = new Set<string>();
    for (const entry of this.entries.values()) {
      const inHook = (address: NativePointer) =>
        (entry.moduleRange !== undefined && contains(entry.moduleRange, address)) || entry.outsideRanges.some((range) => contains(range, address));
      if (addresses.some(inHook)) descriptions.add(entry.description);
    }
    return [...descriptions];
  }

  describeHookedFunctionAt(address: NativePointer): string | undefined {
    let symbol: DebugSymbol | undefined;
    for (const entry of this.entries.values()) {
      if (entry.ranges.some((range) => contains(range, address))) return entry.description;
      if (entry.moduleRange === undefined || !contains(entry.moduleRange, address)) continue;
      symbol ??= DebugSymbol.fromAddress(address);
      const name = functionName(symbol);
      if (name === null) continue;
      if (entry.functionName === undefined) entry.functionName = functionName(DebugSymbol.fromAddress(entry.address));
      if (entry.functionName === name) return entry.description;
    }
    return undefined;
  }
}
