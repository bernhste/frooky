import { logger } from "../shared/logger";
import { CallerMatcher, compileCallerFilter } from "../shared/hook/callerFilter";
import { CallerFilter } from "../shared/frookySettings";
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
  // Addresses whose calls are recorded: the matching modules, or with `not` everything between them.
  private ranges: ModuleRange[] = [];
  onChange?: () => void;

  constructor(
    filter: CallerFilter,
    private readonly target: string,
  ) {
    this.matcher = compileCallerFilter(filter);
    this.filterText = JSON.stringify(filter);
    this.updateRanges();
    // Seed from ModuleRegistry because enumerating modules is unsafe inside the linker while a module loads.
    for (const module of moduleRegistry.modules()) this.addModule(module, false);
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
    const ranges = this.ranges;
    // Indexed loop avoids iterator allocation on every call under QuickJS.
    for (let i = 0; i < ranges.length; i++) {
      if (address.compare(ranges[i].base) >= 0 && address.compare(ranges[i].end) < 0) return true;
    }
    return false;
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

  addModule(module: Module, log = true): void {
    if (!this.matcher.matchesName(module.name)) return;
    if (this.matchingModules.some(({ base }) => base.equals(module.base))) return;
    this.matchingModules.push({ name: module.name, base: module.base, end: module.base.add(module.size) });
    this.updateRanges();
    if (log) logger.debug(`Caller filter on ${this.target}: matches ${module.name}, which was loaded`);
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

  private updateRanges(): void {
    this.ranges = this.matcher.negated ? rangesBetween(this.matchingModules) : this.matchingModules;
  }
}

function rangesBetween(modules: readonly ModuleRange[]): ModuleRange[] {
  const ranges: ModuleRange[] = [];
  let base = NULL;
  for (const module of [...modules].sort((a, b) => a.base.compare(b.base))) {
    ranges.push({ name: `before ${module.name}`, base, end: module.base });
    base = module.end;
  }
  ranges.push({ name: "rest", base, end: ADDRESS_SPACE_END });
  return ranges;
}
