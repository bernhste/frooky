import Java from "frida-java-bridge";
import { classNameCandidates } from "../shared/inputParsing/inputJavaNames";

const factoriesByHashCode = new Map<number, Java.ClassFactory[]>();
let javaSystem: Java.Wrapper | undefined;

function sameLoader(factory: Java.ClassFactory, loader: Java.Wrapper): boolean {
  return factory.loader !== null && (factory.loader.$isSameObject(loader) as boolean);
}

// Retain each loader once on first sight so local-ref arguments don't dangle without allocating a new JNI global ref
// for loaders already seen.
export function classFactoryOf(loader: Java.Wrapper | null): Java.ClassFactory {
  if (loader === null) return Java.classFactory;
  javaSystem ??= Java.use("java.lang.System");
  const hashCode = javaSystem.identityHashCode(loader) as number;
  const known = factoriesByHashCode.get(hashCode)?.find((factory) => sameLoader(factory, loader));
  if (known) return known;

  const retained = Java.retain(loader);
  const factory = Java.ClassFactory.get(retained);
  // frida-java-bridge already had a factory for this loader and keeps its own reference.
  if (factory.loader !== retained) retained.$dispose();
  // Another thread may have added it while the JNI calls above released the JS lock.
  const bucket = factoriesByHashCode.get(hashCode) ?? [];
  if (!bucket.includes(factory)) factoriesByHashCode.set(hashCode, [...bucket, factory]);
  return factory;
}

// Uses a class by its name in a hook file, where a nested class can be written `Outer.Inner`.
export function useDeclaredClass(factory: Java.ClassFactory, name: string): Java.Wrapper {
  let notFound: unknown;
  for (const candidate of classNameCandidates(name)) {
    try {
      return factory.use(candidate);
    } catch (e) {
      notFound ??= e;
    }
  }
  throw notFound;
}
