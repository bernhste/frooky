import Java from "frida-java-bridge";

// The ClassFactory of every class loader seen so far, by System.identityHashCode() of the loader. Different loaders
// can share a hash code, so each bucket lists every factory with it.
const factoriesByHashCode = new Map<number, Java.ClassFactory[]>();
let javaSystem: Java.Wrapper | undefined;

function sameLoader(factory: Java.ClassFactory, loader: Java.Wrapper): boolean {
  return factory.loader !== null && (factory.loader.$isSameObject(loader) as boolean);
}

// Java.ClassFactory.get() of `loader`, the default factory for null (the boot class loader). frida-java-bridge keeps
// the loader a new factory is created with, so `loader` is retained once, the first time it is seen, and may be a
// local reference, e.g. an argument of an observed method. A loader seen before costs no new JNI global reference.
export function classFactoryOf(loader: Java.Wrapper | null): Java.ClassFactory {
  if (loader === null) return Java.classFactory;
  javaSystem ??= Java.use("java.lang.System");
  const hashCode = javaSystem.identityHashCode(loader) as number;
  const known = factoriesByHashCode.get(hashCode)?.find((factory) => sameLoader(factory, loader));
  if (known) return known;

  const retained = Java.retain(loader);
  const factory = Java.ClassFactory.get(retained);
  // frida-java-bridge already had a factory for this loader, e.g. the default one, and keeps its own reference
  if (factory.loader !== retained) retained.$dispose();
  // another thread can have added it while the JNI calls above gave up the JS lock
  const bucket = factoriesByHashCode.get(hashCode) ?? [];
  if (!bucket.includes(factory)) factoriesByHashCode.set(hashCode, [...bucket, factory]);
  return factory;
}
