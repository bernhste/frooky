import Java from "frida-java-bridge";

// Java.registerClass() writes a dex into cacheDir (default /data/local/tmp is not writable by apps) and switches
// Java.classFactory.loader to the new loader; use the app cache dir and restore the previous loader afterwards.
export function registerTestClass(spec: Java.ClassSpec): Java.Wrapper {
  const { loader, cacheDir } = Java.classFactory;
  const packageName: string = Java.use("android.app.ActivityThread").currentPackageName();
  Java.classFactory.cacheDir = `/data/data/${packageName}/cache`;
  try {
    return Java.registerClass(spec);
  } finally {
    (Java.classFactory as { loader: Java.Wrapper | null }).loader = loader;
    Java.classFactory.cacheDir = cacheDir;
  }
}
