import Java from "frida-java-bridge";
import { Resolution, Waiting } from "../../shared/hook/hookManager";
import { setTimeoutOnJsThread } from "../../shared/jsThread";
import { logger } from "../../shared/logger";
import { plural, wildcardPatternToRegExp } from "../../shared/utils";
import { useJavaClass } from "../decoders/utils/javaValues";
import { enumerateLoadedClassNames } from "../javaBridgeWorkarounds";
import { classFactoryOf } from "../javaClassFactories";

// Runs after every call of `method`, see AndroidHookManager.observe()
export type MethodObserver = (instance: Java.Wrapper, args: any[], returnValue: any) => void;
export type ObserveMethod = (method: Java.Method, methodName: string, observer: MethodObserver) => void;

// Called with the classes found for a lookup. With `installNow`, hooks are installed in the callback, e.g. while
// a new class loader is created, so they are in place before the app runs code of these classes.
export type OnClassesFound<T> = (classes: Java.Wrapper[], installNow: boolean) => T;

// What a wildcard lookup does with the classes that match after its Resolution settled, e.g. in a class loader the
// app creates later. `wanted` is false once nothing takes them: the lookup then stops.
export type LaterClasses = { wanted: () => boolean; found: (classes: Java.Wrapper[]) => void };

// A lookup started by find(). `cancel` stops it: its Resolution, if it isn't settled yet, becomes a Waiting that never
// settles.
export type ClassLookup<T> = { resolution: Resolution<T>; cancel: () => void };

type Lookup = {
  javaClass: string; // a class name or a wildcard pattern, e.g. `org.owasp.*.HttpClient`
  pattern?: RegExp;
  classLoader?: string;
  found: (classes: Java.Wrapper[], installNow: boolean) => void;
  // the classes a wildcard lookup found, as `<name>@<identityHashCode() of the class>`, so a class that several
  // class loaders return is found once
  matched: Set<string>;
};

// A lookup for the next run at targetReady. `done` settles its Resolution as Waiting if that run didn't find its class.
type TargetReadyLookup = { lookup: Lookup; done: () => void };

// Watched for new class loaders once targetReady resolves. `new PathClassLoader(...)` doesn't reach the hook
// on its BaseDexClassLoader super constructor, so the subclasses are watched too. Not every Android version has all of them.
const LOADER_CLASSES = [
  "dalvik.system.BaseDexClassLoader",
  "dalvik.system.PathClassLoader",
  "dalvik.system.DexClassLoader",
  "dalvik.system.InMemoryDexClassLoader",
  "dalvik.system.DelegateLastClassLoader",
];

// Finds Java classes in every class loader of the app, including the ones it creates later (e.g. WebView's or a
// plugin's), without polling:
// - a class name is looked up in the default class loader, then in every class loader once the app runs, then in
//   every new BaseDexClassLoader (Path-, Dex-, InMemoryDex- and DelegateLastClassLoader) while it is created
// - a wildcard pattern is matched against the loaded classes and the dex files of every class loader once the app
//   runs, then against the dex files of every new class loader while it is created. With LaterClasses, it keeps
//   matching after its first match.
// - with `classLoader`, a class (or pattern) is only looked up in instances of that ClassLoader subclass, also when
//   one of them loads it later, for custom class loaders that define classes themselves
// The lookups started before targetReady, or together after it, run together: the class loaders and the names of
// their classes are listed once for all of them.
export class JavaClassResolver {
  private readonly lookups = new Set<Lookup>();
  // the class loaders seen so far by identityHashCode(), as the loaders of their ClassFactory: the watched
  // constructors call each other
  private readonly seenLoaders = new Map<number, Java.Wrapper[]>();
  private watchingNewLoaders = false;
  private readonly watchedLoaderClasses = new Map<string, Java.Wrapper | null>();
  // depth of active class lookups per thread, so a thread skips the observed methods its own lookups trigger
  private readonly resolvingDepth = new Map<number, number>();
  // the lookups for the next run at targetReady, see lookUpAtTargetReady()
  private targetReadyLookups: TargetReadyLookup[] = [];

  constructor(
    private readonly observe: ObserveMethod,
    private readonly targetReady: () => Promise<void>,
  ) {}

  // The result of `onFound` for the classes of `javaClass`: right away if the default class loader has the class, else a
  // Resolution decided once the lookups at targetReady have run. A class found later, at any time while the app runs,
  // settles its Waiting. A wildcard pattern with `later` keeps matching: the classes it matches after its Resolution
  // settled go to `later`, each class once.
  find<T>(javaClass: string, classLoader: string | undefined, onFound: OnClassesFound<T>, later?: LaterClasses): ClassLookup<T> {
    // most classes are in the default class loader, also before the app runs
    if (!javaClass.includes("*") && !classLoader) {
      const javaClassWrapper = this.use(javaClass);
      if (javaClassWrapper) {
        logger.debug(`Java class '${javaClass}' resolved.`);
        return { resolution: onFound([javaClassWrapper], false), cancel: () => {} };
      }
    }

    const pattern = javaClass.includes("*") ? wildcardPatternToRegExp(javaClass) : undefined;
    // the Resolution's own, then the ones of its Waiting, see settleWaiting()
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

  // Runs `lookup` with the other lookups started before targetReady resolves, or in the same turn of the event loop
  // after it
  private lookUpAtTargetReady(targetReadyLookup: TargetReadyLookup): void {
    this.targetReadyLookups.push(targetReadyLookup);
    if (this.targetReadyLookups.length > 1) return;
    // in spawn mode while the app's main thread is held back, see TargetReady: hooks found here are installed in time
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
    // reads the names of every class in the app, so not on the app thread that reached targetReady
    setTimeoutOnJsThread(() => {
      const lookups = patterns.map(({ lookup }) => lookup).filter((lookup) => this.lookups.has(lookup));
      this.matchPatterns(lookups, existingLoaders(), true);
      for (const { done } of patterns) done();
    }, 0);
  }

  private isResolving(): boolean {
    return this.resolvingDepth.has(Process.getCurrentThreadId());
  }

  // null for a class that `loader` (default: the app's class loader) doesn't have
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

  // Passes the classes of `classes` that the wildcard lookup hasn't found yet to it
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

  // Watches the constructors of BaseDexClassLoader, which every class loader that reads dex files extends, and of
  // its subclasses in LOADER_CLASSES.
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

  // Whether `loader` was seen before, and records it if not. Its ClassFactory keeps the reference.
  private seenBefore(loader: Java.Wrapper): boolean {
    const hashCode = useJavaClass("java.lang.System").identityHashCode(loader) as number;
    const seen = this.seenLoaders.get(hashCode) ?? [];
    if (seen.some((seenLoader) => seenLoader.$isSameObject(loader))) return true;
    const factoryLoader = classFactoryOf(loader).loader;
    if (factoryLoader) this.seenLoaders.set(hashCode, [...seen, factoryLoader]);
    return false;
  }

  // Runs on the app's thread that creates the class loader, before any class of it is used. Wildcards are matched
  // here too, so their hooks are in place before the app uses the class loader, at the cost of reading the names of
  // the classes in its dex files on that thread (about 0.1 s for a large APK).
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

  // Matches the wildcard lookups `patternLookups` against the classes in the dex files of `loaders`, and with
  // `includeLoaded` against every loaded class (e.g. the framework's, which are in no dex file of a class loader).
  private matchPatterns(patternLookups: Lookup[], loaders: Java.Wrapper[], includeLoaded: boolean): void {
    if (patternLookups.length === 0) return;

    // class name -> the class loader with that class in its dex file, or null for a loaded class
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
      // cancelled or done by an earlier lookup's hooks, which run app code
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

  // The names of the classes in the dex files of a BaseDexClassLoader, empty for other class loaders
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

  // Watches `loadClass(String)` of the ClassLoader subclass `classLoader`, which a custom class loader that
  // defines classes itself (e.g. with DexFile.loadClass()) runs for every class it loads. `existingLoaders` lists the
  // class loaders to look for `classLoader` in when the default one doesn't have it.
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

  // The loadClass(String) that runs for instances of `loaderClass`: its own, or the one it inherits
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

  // Runs on the app's thread before loadClass() returns the class, so hooks are in place before it is used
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
