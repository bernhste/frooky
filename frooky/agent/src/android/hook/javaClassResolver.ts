import Java from "frida-java-bridge";
import { Resolution, Waiting } from "../../shared/hook/hookManager";
import { setTimeoutOnJsThread } from "../../shared/jsThread";
import { logger } from "../../shared/logger";
import { compileClassPattern, NamePattern, plural } from "../../shared/utils";
import { useJavaClass } from "../decoders/utils/javaValues";
import { enumerateLoadedClassNames } from "../javaBridgeWorkarounds";
import { classFactoryOf } from "../javaClassFactories";

export type MethodObserver = (instance: Java.Wrapper, args: any[], returnValue: any) => void;
export type ObserveMethod = (method: Java.Method, methodName: string, observer: MethodObserver) => void;
export type OnClassesFound<T> = (classes: Java.Wrapper[], installNow: boolean) => T;
export type LaterClasses = { wanted: () => boolean; found: (classes: Java.Wrapper[]) => void };
export type ClassLookup<T> = { resolution: Resolution<T>; cancel: () => void };

type Lookup = {
  javaClass: string;
  pattern?: NamePattern;
  classLoader?: string;
  found: (classes: Java.Wrapper[], installNow: boolean) => void;
  matched: Set<string>;
};

type TargetReadyLookup = { lookup: Lookup; done: () => void };

// Subclasses are watched explicitly because `new PathClassLoader(...)` does not trigger a hook on the
// BaseDexClassLoader super constructor.
const LOADER_CLASSES = [
  "dalvik.system.BaseDexClassLoader",
  "dalvik.system.PathClassLoader",
  "dalvik.system.DexClassLoader",
  "dalvik.system.InMemoryDexClassLoader",
  "dalvik.system.DelegateLastClassLoader",
];

export class JavaClassResolver {
  private readonly lookups = new Set<Lookup>();
  // Watched loader constructors call each other; deduplicate loaders using their ClassFactory's retained reference.
  private readonly seenLoaders = new Map<number, Java.Wrapper[]>();
  private watchingNewLoaders = false;
  private readonly watchedLoaderClasses = new Map<string, Java.Wrapper | null>();
  // Per-thread depth of active lookups so a thread ignores observed loader calls it triggered itself.
  private readonly resolvingDepth = new Map<number, number>();
  private targetReadyLookups: TargetReadyLookup[] = [];

  constructor(
    private readonly observe: ObserveMethod,
    private readonly targetReady: () => Promise<void>,
  ) {}

  find<T>(javaClass: string, classLoader: string | undefined, onFound: OnClassesFound<T>, later?: LaterClasses): ClassLookup<T> {
    if (!javaClass.includes("*") && !classLoader) {
      const javaClassWrapper = this.use(javaClass);
      if (javaClassWrapper) {
        logger.debug(`Java class '${javaClass}' resolved.`);
        return { resolution: onFound([javaClassWrapper], false), cancel: () => {} };
      }
    }

    const pattern = javaClass.includes("*") ? compileClassPattern(javaClass) : undefined;
    let settle: { resolve: (result: T | Waiting<T>) => void; reject: (reason: unknown) => void } | undefined;
    let settleLater: { resolve: (result: T) => void; reject: (reason: unknown) => void } | undefined;
    let foundFirst = false;
    const resolution = new Promise<T | Waiting<T>>((resolve, reject) => (settle = { resolve, reject }));
    const settleWaiting = () => {
      const current = settle;
      if (!current) return;
      settle = undefined;
      current.resolve({ waiting: new Promise<T>((resolve, reject) => (settleLater = { resolve, reject })) });
    };
    const lookup: Lookup = {
      javaClass,
      pattern,
      classLoader,
      matched: new Set(),
      found: (classes, installNow) => {
        if (foundFirst) {
          if (later?.wanted()) later.found(classes);
          else this.lookups.delete(lookup);
          return;
        }
        foundFirst = true;
        if (!pattern || !later) this.lookups.delete(lookup);
        const current = settle ?? settleLater;
        settle = undefined;
        try {
          current?.resolve(onFound(classes, installNow));
        } catch (e) {
          current?.reject(e);
        }
      },
    };

    logger.debug(`Waiting for Java class '${javaClass}'${classLoader ? ` from class loader '${classLoader}'` : ""}.`);
    this.lookups.add(lookup);
    this.lookUpAtTargetReady({ lookup, done: settleWaiting });
    return {
      resolution,
      cancel: () => {
        if (!this.lookups.delete(lookup)) return;
        logger.debug(`Stopped waiting for Java class '${javaClass}'.`);
        settleWaiting();
      },
    };
  }

  private lookUpAtTargetReady(targetReadyLookup: TargetReadyLookup): void {
    this.targetReadyLookups.push(targetReadyLookup);
    if (this.targetReadyLookups.length > 1) return;
    // In spawn mode this runs while TargetReady holds back the main thread, installing hooks before app code runs.
    void this.targetReady().then(() => {
      const batch = this.targetReadyLookups;
      this.targetReadyLookups = [];
      this.lookUpInExistingLoaders(batch);
    });
  }

  private lookUpInExistingLoaders(batch: TargetReadyLookup[]): void {
    const active = batch.filter(({ lookup }) => this.lookups.has(lookup));
    let loaders: Java.Wrapper[] | undefined;
    const existingLoaders = () => (loaders ??= this.existingLoaders());
    if (active.length > 0) this.watchNewLoaders();
    for (const classLoader of new Set(active.map(({ lookup }) => lookup.classLoader))) {
      if (classLoader) this.watchLoaderClass(classLoader, existingLoaders);
    }

    const patterns: TargetReadyLookup[] = [];
    for (const targetReadyLookup of batch) {
      const { lookup, done } = targetReadyLookup;
      if (lookup.pattern && !lookup.classLoader && this.lookups.has(lookup)) {
        patterns.push(targetReadyLookup);
        continue;
      }
      if (!lookup.pattern && this.lookups.has(lookup)) this.findInLoaders(lookup, existingLoaders());
      done();
    }
    if (patterns.length === 0) return;
    // Defer off the app thread that reached targetReady because pattern matching scans all class names.
    setTimeoutOnJsThread(() => {
      const lookups = patterns.map(({ lookup }) => lookup).filter((lookup) => this.lookups.has(lookup));
      this.matchPatterns(lookups, existingLoaders(), true);
      for (const { done } of patterns) done();
    }, 0);
  }

  private isResolving(): boolean {
    return this.resolvingDepth.has(Process.getCurrentThreadId());
  }

  private use(javaClass: string, loader: Java.Wrapper | null = null): Java.Wrapper | null {
    const tid = Process.getCurrentThreadId();
    this.resolvingDepth.set(tid, (this.resolvingDepth.get(tid) ?? 0) + 1);
    try {
      return classFactoryOf(loader).use(javaClass);
    } catch (_) {
      return null;
    } finally {
      const depth = (this.resolvingDepth.get(tid) ?? 1) - 1;
      if (depth > 0) this.resolvingDepth.set(tid, depth);
      else this.resolvingDepth.delete(tid);
    }
  }

  private existingLoaders(): Java.Wrapper[] {
    try {
      return Java.enumerateClassLoadersSync();
    } catch (e) {
      logger.warn(`Failed to list the class loaders: ${e}`);
      return [];
    }
  }

  private isInstanceOf(loader: Java.Wrapper, classLoader: string): boolean {
    const loaderClass = this.watchedLoaderClasses.get(classLoader);
    return !!loaderClass && loaderClass.class.isInstance(loader);
  }

  private findInLoaders(lookup: Lookup, loaders: Java.Wrapper[]): void {
    for (const loader of loaders) {
      if (lookup.classLoader && !this.isInstanceOf(loader, lookup.classLoader)) continue;
      const javaClassWrapper = this.use(lookup.javaClass, loader);
      if (javaClassWrapper) {
        logger.debug(`Java class '${lookup.javaClass}' resolved in class loader ${loader.$className}.`);
        lookup.found([javaClassWrapper], true);
        return;
      }
    }
  }

  private foundMatches(lookup: Lookup, classes: Java.Wrapper[]): void {
    const javaSystem = useJavaClass("java.lang.System");
    const newClasses = classes.filter((javaClass) => {
      const key = `${javaClass.$className}@${javaSystem.identityHashCode(javaClass.class)}`;
      if (lookup.matched.has(key)) return false;
      lookup.matched.add(key);
      return true;
    });
    if (newClasses.length > 0) lookup.found(newClasses, true);
  }

  private watchNewLoaders(): void {
    if (this.watchingNewLoaders) return;
    this.watchingNewLoaders = true;
    for (const loaderClass of LOADER_CLASSES) {
      const wrapper = this.use(loaderClass);
      if (!wrapper) {
        logger.debug(`Class loader class '${loaderClass}' not found, not watched.`);
        continue;
      }
      try {
        for (const constructor of wrapper.$init.overloads) {
          this.observe(constructor, "$init", (loader) => this.onNewLoader(loader));
        }
      } catch (e) {
        logger.warn(`Failed to watch new instances of ${loaderClass}, classes in them are not found: ${e}`);
      }
    }
  }

  private seenBefore(loader: Java.Wrapper): boolean {
    const hashCode = useJavaClass("java.lang.System").identityHashCode(loader) as number;
    const seen = this.seenLoaders.get(hashCode) ?? [];
    if (seen.some((seenLoader) => seenLoader.$isSameObject(loader))) return true;
    const factoryLoader = classFactoryOf(loader).loader;
    if (factoryLoader) this.seenLoaders.set(hashCode, [...seen, factoryLoader]);
    return false;
  }

  // Match synchronously on the creating thread so hooks are installed before the app uses the new class loader.
  private onNewLoader(loader: Java.Wrapper): void {
    if (this.isResolving() || this.lookups.size === 0 || this.seenBefore(loader)) return;

    const patternLookups: Lookup[] = [];
    for (const lookup of [...this.lookups]) {
      if (lookup.classLoader) continue;
      if (lookup.pattern) patternLookups.push(lookup);
      else this.findInLoaders(lookup, [loader]);
    }
    this.matchPatterns(patternLookups, [loader], false);
  }

  private matchPatterns(patternLookups: Lookup[], loaders: Java.Wrapper[], includeLoaded: boolean): void {
    if (patternLookups.length === 0) return;

    const candidates = new Map<string, Java.Wrapper | null>();
    if (includeLoaded) {
      for (const name of enumerateLoadedClassNames()) candidates.set(name, null);
    }
    for (const loader of loaders) {
      for (const name of this.classNamesOf(loader)) {
        if (!candidates.get(name)) candidates.set(name, loader);
      }
    }

    for (const lookup of patternLookups) {
      // An earlier lookup's hook installation can run app code and cancel or finish this lookup.
      if (!this.lookups.has(lookup)) continue;
      const classes: Java.Wrapper[] = [];
      for (const [name, loader] of candidates) {
        if (!lookup.pattern!.test(name)) continue;
        const javaClassWrapper = this.use(name, loader);
        if (javaClassWrapper) classes.push(javaClassWrapper);
        else logger.debug(`Failed to resolve matched Java class '${name}'.`);
      }
      if (classes.length === 0) continue;
      logger.debug(`${plural(classes.length, "Java class", "Java classes")} matching wildcard pattern '${lookup.javaClass}' resolved.`);
      this.foundMatches(lookup, classes);
    }
  }

  private classNamesOf(loader: Java.Wrapper): string[] {
    try {
      const baseDexClassLoader = useJavaClass("dalvik.system.BaseDexClassLoader");
      if (!baseDexClassLoader.class.isInstance(loader)) return [];
      const dexFileClass = useJavaClass("dalvik.system.DexFile");
      const names: string[] = [];
      for (const element of Java.cast(loader, baseDexClassLoader).pathList.value.dexElements.value) {
        const dexFile = element.dexFile.value;
        if (dexFile !== null) names.push(...dexFileClass.getClassNameList(dexFile.mCookie.value));
      }
      return names;
    } catch (e) {
      logger.debug(`Failed to list the classes of class loader ${loader.$className}: ${e}`);
      return [];
    }
  }

  private watchLoaderClass(classLoader: string, existingLoaders: () => Java.Wrapper[]): void {
    if (this.watchedLoaderClasses.has(classLoader)) return;
    const loaderClass = this.use(classLoader) ?? this.findInEveryLoader(classLoader, existingLoaders());
    this.watchedLoaderClasses.set(classLoader, loaderClass);
    if (!loaderClass) {
      logger.warn(`Class loader '${classLoader}' not found. Its classes are not hooked.`);
      return;
    }
    try {
      this.observe(this.mostDerivedLoadClass(loaderClass), "loadClass", (loader, args, loadedClass) =>
        this.onLoadClass(classLoader, loader, args, loadedClass),
      );
    } catch (e) {
      logger.warn(`Failed to watch class loader '${classLoader}': ${e}`);
    }
  }

  private findInEveryLoader(javaClass: string, loaders: Java.Wrapper[]): Java.Wrapper | null {
    for (const loader of loaders) {
      const javaClassWrapper = this.use(javaClass, loader);
      if (javaClassWrapper) return javaClassWrapper;
    }
    return null;
  }

  private mostDerivedLoadClass(loaderClass: Java.Wrapper): Java.Method {
    const stringClass = useJavaClass("java.lang.String").class;
    for (let javaClass = loaderClass.class; javaClass !== null; javaClass = javaClass.getSuperclass()) {
      try {
        javaClass.getDeclaredMethod("loadClass", Java.array("java.lang.Class", [stringClass]));
      } catch (_) {
        continue;
      }
      const declaringClass = this.use(javaClass.getName(), javaClass.getClassLoader());
      if (!declaringClass) break;
      return declaringClass.loadClass.overload("java.lang.String");
    }
    throw new Error(`'${loaderClass.$className}' has no loadClass(String)`);
  }

  private onLoadClass(classLoader: string, loader: Java.Wrapper, args: any[], loadedClass: Java.Wrapper | null): void {
    if (this.isResolving() || loadedClass === null || !this.isInstanceOf(loader, classLoader)) return;
    const name = String(args[0]);
    let javaClassWrapper: Java.Wrapper | null | undefined;
    for (const lookup of [...this.lookups]) {
      if (lookup.classLoader !== classLoader) continue;
      if (lookup.pattern ? !lookup.pattern.test(name) : lookup.javaClass !== name) continue;
      javaClassWrapper ??= this.use(loadedClass.getName(), loadedClass.getClassLoader());
      if (!javaClassWrapper) return;
      logger.debug(`Java class '${name}' loaded by class loader '${classLoader}'.`);
      if (lookup.pattern) this.foundMatches(lookup, [javaClassWrapper]);
      else lookup.found([javaClassWrapper], true);
    }
  }
}
