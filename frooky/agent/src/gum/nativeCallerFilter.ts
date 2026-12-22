import { logger } from "../shared/logger";
import type { CallerMatcher } from "../shared/hook/callerFilter";
import { compileCallerFilter } from "../shared/hook/callerFilter";
import type { CallerFilter } from "../shared/frookySettings";
import type { Hook } from "../shared/hook/hook";
import { countFilteredCall } from "../shared/hook/hook";
import { moduleRegistry } from "./moduleRegistry";

type ModuleRange = { name: string; base: NativePointer; end: NativePointer };

const ADDRESS_SPACE_END = ptr("0xffffffffffffffff");

// Filters reported as matching no module, until one of their modules loads.
const warnedFilters = new Set<string>();
const activeFilters = new Set<NativeCallerFilter>();
let stopLoad: (() => void) | undefined;
let stopUnload: (() => void) | undefined;

export class NativeCallerFilter {
  private readonly matcher: CallerMatcher;
  private readonly filterText: string;
  private matchingModules: ModuleRange[] = [];
  // Addresses whose calls are recorded: the matching modules, or with `not` everything between them. Both lists are sorted by address.
  private ranges: ModuleRange[] = [];
  onChange?: () => void;

  constructor(
    filter: CallerFilter,
    private readonly target: string,
  ) {
    this.matcher = compileCallerFilter(filter);
    this.filterText = JSON.stringify(filter);
    // Seed from ModuleRegistry because enumerating modules is unsafe inside the linker while a module loads.
    for (const module of moduleRegistry.modules()) this.insertModule(module);
    this.updateRanges();
    activeFilters.add(this);
    if (!stopLoad) {
      stopLoad = moduleRegistry.onLoadSync((m) => activeFilters.forEach((f) => f.addModule(m)), "ranges");
      stopUnload = moduleRegistry.onUnloadSync((m) => activeFilters.forEach((f) => f.removeModule(m)));
    }
  }

  // Logs what the filter records, as a warning once per filter if that is nothing, e.g. because of a misspelled module name.
  report(): void {
    logger.debug(this.describe());
    if (this.ranges.length > 0 || warnedFilters.has(this.filterText)) return;
    warnedFilters.add(this.filterText);
    logger.warn(`No loaded module matches the callerFilter ${this.filterText}: its hooks drop all calls until one loads`);
  }

  describe(): string {
    const names = this.matchingModules.map((module) => module.name).join(", ");
    if (this.matcher.negated) return `Caller filter on ${this.target}: records all calls${names && ` except those from ${names}`}`;
    if (!names) return `Caller filter on ${this.target}: no loaded module matches ${this.filterText}, all calls are dropped until one loads`;
    return `Caller filter on ${this.target}: records calls from ${names}`;
  }

  get moduleRanges(): readonly ModuleRange[] {
    return this.ranges;
  }

  matches(address: NativePointer): boolean {
    const index = countStartingUpTo(this.ranges, address);
    return index > 0 && address.compare(this.ranges[index - 1].end) < 0;
  }

  dispose(): void {
    activeFilters.delete(this);
    if (activeFilters.size === 0) {
      stopLoad?.();
      stopUnload?.();
      stopLoad = stopUnload = undefined;
    }
    this.ranges = [];
    this.onChange = undefined;
  }

  addModule(module: Module): void {
    if (!this.insertModule(module)) return;
    this.updateRanges();
    logger.debug(`Caller filter on ${this.target}: matches ${module.name}, which was loaded`);
    if (warnedFilters.delete(this.filterText)) logger.info(`The callerFilter ${this.filterText} now matches ${module.name}`);
    this.onChange?.();
  }

  removeModule(module: Module): void {
    const remaining = this.matchingModules.filter(({ base }) => !base.equals(module.base));
    if (remaining.length === this.matchingModules.length) return;
    this.matchingModules = remaining;
    this.updateRanges();
    logger.debug(`Caller filter on ${this.target}: ${module.name} was unloaded`);
    this.onChange?.();
  }

  private insertModule({ name, base, size }: Module): boolean {
    if (!this.matcher.matchesName(name)) return false;
    const modules = this.matchingModules;
    const index = countStartingUpTo(modules, base);
    if (index > 0 && modules[index - 1].base.equals(base)) return false;
    modules.splice(index, 0, { name, base, end: base.add(size) });
    return true;
  }

  private updateRanges(): void {
    this.ranges = this.matcher.negated ? rangesBetween(this.matchingModules) : this.matchingModules;
  }
}

// The number of ranges that start at or before the address. Modules don't overlap, so only the last of them can contain it.
function countStartingUpTo(sortedRanges: readonly ModuleRange[], address: NativePointer): number {
  let low = 0;
  let high = sortedRanges.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (address.compare(sortedRanges[middle].base) >= 0) low = middle + 1;
    else high = middle;
  }
  return low;
}

function rangesBetween(modules: readonly ModuleRange[]): ModuleRange[] {
  const ranges: ModuleRange[] = [];
  let base = NULL;
  for (const module of modules) {
    ranges.push({ name: `before ${module.name}`, base, end: module.base });
    base = module.end;
  }
  ranges.push({ name: "rest", base, end: ADDRESS_SPACE_END });
  return ranges;
}

export function onlyMatchingCallers<A, C>(
  hook: Hook,
  callerFilter: NativeCallerFilter,
  enter: (context: InvocationContext, args: A) => C | undefined,
): (context: InvocationContext, args: A) => C | undefined {
  return (context, args) => {
    if (callerFilter.matches(context.returnAddress)) return enter(context, args);
    countFilteredCall(hook);
    return undefined;
  };
}
