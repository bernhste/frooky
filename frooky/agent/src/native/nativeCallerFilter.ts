import { logger } from "../shared/logger";
import { compileCallerFilter } from "../shared/platformStackTrace";

type ModuleRange = { name: string; base: NativePointer; end: NativePointer };

// Tracked via a module observer because enumerating modules is unsafe inside the linker while a module loads.
const loadedModules = new Map<string, Module>();
const activeFilters = new Set<NativeCallerFilter>();
let moduleObserver: ModuleObserver | undefined;

function observeModules(): void {
  // Attaching invokes onAdded() for every already-loaded module.
  moduleObserver ??= Process.attachModuleObserver({
    // Runs on the loading thread inside the linker before module constructors.
    onAdded: (module) => {
      loadedModules.set(module.base.toString(), module);
      activeFilters.forEach((filter) => filter.addModule(module));
    },
    onRemoved: (module) => {
      loadedModules.delete(module.base.toString());
      activeFilters.forEach((filter) => filter.removeModule(module));
    },
  });
}

export class NativeCallerFilter {
  private readonly regExps: RegExp[];
  private ranges: ModuleRange[] = [];
  onChange?: () => void;

  constructor(
    private readonly patterns: string[],
    private readonly target: string,
  ) {
    this.regExps = compileCallerFilter(patterns);
    observeModules();
    loadedModules.forEach((module) => this.addModule(module, false));
    activeFilters.add(this);
  }

  describe(): string {
    if (this.ranges.length === 0) {
      return `Caller filter on ${this.target}: no loaded module matches ${this.patterns.join(", ")}, all calls are dropped until one loads`;
    }
    return `Caller filter on ${this.target}: records calls from ${this.ranges.map((range) => range.name).join(", ")}`;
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
    this.ranges = [];
    this.onChange = undefined;
  }

  addModule(module: Module, log = true): void {
    if (!this.regExps.some((regExp) => regExp.test(module.name))) return;
    if (this.ranges.some((range) => range.base.equals(module.base))) return;
    this.ranges.push({ name: module.name, base: module.base, end: module.base.add(module.size) });
    if (log) logger.debug(`Caller filter on ${this.target}: records calls from ${module.name}, which was loaded`);
    this.onChange?.();
  }

  removeModule(module: Module): void {
    const count = this.ranges.length;
    this.ranges = this.ranges.filter((range) => !range.base.equals(module.base));
    if (this.ranges.length === count) return;
    logger.debug(`Caller filter on ${this.target}: ${module.name} was unloaded`);
    this.onChange?.();
  }
}
