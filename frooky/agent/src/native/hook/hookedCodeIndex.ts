import { CrashHookLookup } from "../../shared/crashReporter";
import { findCachedModuleByAddress } from "../cachedModuleMap";

// A range of code that belongs to an installed hook, e.g. the bytes the Interceptor patched at a hooked function
export type HookedCodeRange = { start: NativePointer; size: number };

// An installed hook, as the crash reporter sees it
export type HookedCode = {
  // e.g. `libfoo.so+0x1a2b4`, `-[NSUserDefaults setObject:forKey:]` or `MyApp.Login.check(user:)`
  description: string;
  // the hooked function or method implementation: frames with its symbol are in the hooked function
  address: NativePointer;
  // the module of `address`, looked up if not given; null for code outside any module, e.g. a method
  // implementation the ObjC bridge created as a NativeCallback
  module?: Module | null;
  // code where a fault or frame is in the hook itself, e.g. the bytes the Interceptor patched or the entry of the
  // NativeCallback a swizzled method points to
  ranges: HookedCodeRange[];
};

// [start, end) of a module with hooks, or of a hook's range outside these modules
type AddressRange = { start: NativePointer; end: NativePointer };

type Entry = {
  description: string;
  address: NativePointer;
  module: Module | null;
  moduleRange?: AddressRange;
  ranges: AddressRange[];
  // the ranges not in `moduleRange`, which `outsideRanges` holds
  outsideRanges: AddressRange[];
  // the function name of `address`, see functionNameAt(); looked up on the first crash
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

// e.g. `receive_utf8` for `receive_utf8+0x3`; null without a symbol
function functionName(symbol: DebugSymbol): string | null {
  return symbol.name === null || symbol.name.startsWith("0x") ? null : symbol.name.replace(/\+0x[0-9a-f]+$/, "");
}

// The installed hooks of one hook manager, by hook, for the crash reporter's questions about addresses. The ranges
// isInHookedCode() compares are kept in arrays that add() and delete() update, as it runs in the signal handler.
export class HookedCodeIndex<THook extends object> implements CrashHookLookup {
  private readonly entries = new Map<THook, Entry>();
  // by the module's base address
  private readonly modules = new Map<string, HookedModule>();
  private readonly moduleRanges: AddressRange[] = [];
  private readonly outsideRanges: AddressRange[] = [];

  has(hook: THook): boolean {
    return this.entries.has(hook);
  }

  // Replaces the code of a hook that is already added
  add(hook: THook, code: HookedCode): void {
    this.delete(hook);
    const module = code.module !== undefined ? code.module : findCachedModuleByAddress(code.address.strip());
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
  }

  delete(hook: THook): void {
    const entry = this.entries.get(hook);
    if (!entry) return;
    this.entries.delete(hook);
    for (const range of entry.outsideRanges) this.outsideRanges.splice(this.outsideRanges.indexOf(range), 1);
    if (entry.module === null) return;
    const key = entry.module.base.toString();
    const hookedModule = this.modules.get(key)!;
    if (--hookedModule.hooks > 0) return;
    this.modules.delete(key);
    this.moduleRanges.splice(this.moduleRanges.indexOf(hookedModule.range), 1);
  }

  // Whether `address` is in a module with an installed hook, or in a hook's code outside these modules. Runs in the
  // signal handler for every native exception, see installCrashReporter(): indexed loops, address comparisons only.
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

  // The installed hooks (e.g. `libfoo.so+0x1a2b4`) in the modules that contain any of `addresses`, or whose code
  // outside a module does, without duplicates
  describeHooksInModulesOf(addresses: NativePointer[]): string[] {
    const descriptions = new Set<string>();
    for (const entry of this.entries.values()) {
      const inHook = (address: NativePointer) =>
        (entry.moduleRange !== undefined && contains(entry.moduleRange, address)) || entry.outsideRanges.some((range) => contains(range, address));
      if (addresses.some(inHook)) descriptions.add(entry.description);
    }
    return [...descriptions];
  }

  // The installed hook whose function contains `address`: `address` is in one of the hook's ranges, or has the same
  // symbol as the hooked function (e.g. `receive_utf8+0x3` and `receive_utf8`)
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
