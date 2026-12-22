import Java from "frida-java-bridge";
import type { AgentContext } from "../../shared/hook/agentContext";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../../shared/defaultValues";
import type { JavaHookDeclaration } from "../../shared/hook/hookDeclaration";
import type { Resolution } from "../../shared/hook/hookManager";
import { isWaiting } from "../../shared/hook/hookManager";
import type { PlatformStackTrace } from "../../shared/platformStackTrace";
import { HANG_TIMEOUT_MS } from "../../shared/testSupport";
import { sleepMilliseconds } from "../../shared/utils";
import { registerTestClass } from "../decoders/utils/registerTestClass";
import type { JavaHook } from "./javaHook";
import { createTestHookManager } from "./testHookManager";

const stackTrace: PlatformStackTrace = { build: () => ({ javaStackTrace: [], nativeStackTrace: [] }) };
const frookyAgent = {} as AgentContext;

function javaHook(javaClass: string, method: string, classLoader?: string): JavaHookDeclaration {
  return { javaClass, method, classLoader, hookSettings: DEFAULT_HOOK_SETTINGS, decoderSettings: DEFAULT_BASE_DECODER_SETTINGS };
}

// the result of `resolution`, or "timeout" if it hangs
async function eventuallyWithin<T>(resolution: Resolution<T>, timeoutMs = HANG_TIMEOUT_MS): Promise<T | "timeout"> {
  const result = await resolution;
  const promise = isWaiting(result) ? result.waiting : Promise.resolve(result);
  return Promise.race([promise, sleepMilliseconds(timeoutMs).then(() => "timeout" as const)]);
}

function runOnJavaThread(name: string, body: () => void): { thread: Java.Wrapper; error: () => unknown } {
  let caught: unknown;
  const Runnable = registerTestClass({
    name,
    implements: [Java.use("java.lang.Runnable")],
    methods: {
      run: {
        returnType: "void",
        argumentTypes: [],
        implementation: () => {
          try {
            body();
          } catch (e) {
            caught = e;
          }
        },
      },
    },
  });
  const thread = Java.use("java.lang.Thread").$new(Runnable.$new());
  thread.start();
  return { thread, error: () => caught };
}

describe("JavaClassResolver", () => {
  it("finds nested classes written with '.' and prefers the name as written", async () => {
    const suffix = `${Date.now()}n`;
    const outer = `com.frooky.test.Outer${suffix}`;
    const methods = { greet: { returnType: "java.lang.String", argumentTypes: [], implementation: () => "hi" } };
    registerTestClass({ name: `${outer}$Both`, methods });
    registerTestClass({ name: `${outer}.Both`, methods });
    const manager = createTestHookManager(stackTrace, frookyAgent);

    const resolvedName = async (javaClass: string, method: string) => {
      const [resolution] = await manager.resolveHooks([javaHook(javaClass, method)]);
      return String(((await eventuallyWithin(resolution)) as JavaHook[])[0].method.holder.$className);
    };
    try {
      expect(await resolvedName("android.security.keystore.KeyGenParameterSpec.Builder", "build")).toBe(
        "android.security.keystore.KeyGenParameterSpec$Builder",
      );
      expect(await resolvedName("android.security.keystore.KeyGenParameterSpec$Builder", "build")).toBe(
        "android.security.keystore.KeyGenParameterSpec$Builder",
      );
      expect(await resolvedName(`${outer}.Both`, "greet")).toBe(`${outer}.Both`);
    } finally {
      await manager.prepareDetach();
    }
  });

  it("finds a nested class and class loader written with '.' once the class loader loads the class", async () => {
    const suffix = `${Date.now()}l`;
    const targetName = `com.frooky.test.Late${suffix}$Target`;
    const loaderName = `com.frooky.test.Plugins${suffix}$Loader`;
    const target = registerTestClass({
      name: targetName,
      methods: { greet: { returnType: "java.lang.String", argumentTypes: [], implementation: () => "hi" } },
    });
    const Loader = registerTestClass({
      name: loaderName,
      superClass: Java.use("java.lang.ClassLoader"),
      methods: {
        loadClass: [
          {
            returnType: "java.lang.Class",
            argumentTypes: ["java.lang.String"],
            implementation: (name: string) => (name === targetName ? target.class : null),
          },
        ],
      },
    });
    const manager = createTestHookManager(stackTrace, frookyAgent);
    try {
      const [resolution] = await manager.resolveHooks([javaHook(targetName.replace("$", "."), "greet", loaderName.replace("$", "."))]);
      expect(isWaiting(await resolution)).toBe(true);
      Loader.$new().loadClass(targetName);

      const resolved = await eventuallyWithin(resolution);
      expect(resolved).not.toBe("timeout");
      expect((resolved as JavaHook[])[0].method.holder.$className).toBe(targetName);
    } finally {
      await manager.prepareDetach();
    }
  });

  it("resolves onLoadClass on another thread while the current thread is inside use()", async () => {
    const suffix = `${Date.now()}a`;
    const slowName = `com.frooky.test.SlowClass${suffix}`;
    const targetName = `com.frooky.test.FastTarget${suffix}`;
    const CountDownLatch = Java.use("java.util.concurrent.CountDownLatch");
    const TimeUnit = Java.use("java.util.concurrent.TimeUnit");
    const enteredUse = CountDownLatch.$new(1);
    const workerDone = CountDownLatch.$new(1);
    let slowCalls = 0;

    const target = registerTestClass({
      name: targetName,
      methods: { greet: { returnType: "java.lang.String", argumentTypes: [], implementation: () => "hi" } },
    });
    // blocks inside loadClass(slowName) when PathClassLoader delegates to its parent during onNewLoader()
    const BlockingLoader = registerTestClass({
      name: `com.frooky.test.BlockingLoadTrigger${suffix}`,
      superClass: Java.use("java.lang.ClassLoader"),
      methods: {
        loadClass: [
          {
            returnType: "java.lang.Class",
            argumentTypes: ["java.lang.String", "boolean"],
            implementation: (name: string) => {
              if (name === slowName) {
                slowCalls++;
                enteredUse.countDown();
                workerDone.await(5, TimeUnit.SECONDS.value);
              }
              return null;
            },
          },
        ],
      },
    });
    const PluginLoader = registerTestClass({
      name: `com.frooky.test.ConcurrentPluginLoader${suffix}`,
      superClass: Java.use("java.lang.ClassLoader"),
      methods: {
        loadClass: [
          {
            returnType: "java.lang.Class",
            argumentTypes: ["java.lang.String"],
            implementation: (name: string) => (name === targetName ? target.class : null),
          },
        ],
      },
    });
    const manager = createTestHookManager(stackTrace, frookyAgent);

    try {
      const [targetResolution, slowResolution] = await manager.resolveHooks([
        javaHook(targetName, "greet", PluginLoader.$className),
        javaHook(slowName, "greet"),
      ]);
      expect(isWaiting(await targetResolution)).toBe(true);
      expect(isWaiting(await slowResolution)).toBe(true);

      const worker = runOnJavaThread(`com.frooky.test.LoadClassWorker${suffix}`, () => {
        try {
          if (enteredUse.await(5, TimeUnit.SECONDS.value)) {
            PluginLoader.$new().loadClass(targetName);
          }
        } finally {
          workerDone.countDown();
        }
      });

      // creating PathClassLoader enters onNewLoader() -> use(slowName, loader), delegating to BlockingLoader
      Java.use("dalvik.system.PathClassLoader").$new("", BlockingLoader.$new());
      worker.thread.join(5000);
      expect(worker.error()).toBeUndefined();
      expect(slowCalls).toBeGreaterThan(0);

      const resolved = await eventuallyWithin(targetResolution);
      expect(resolved).not.toBe("timeout");
      expect((resolved as JavaHook[])[0].method.holder.$className).toBe(targetName);
    } finally {
      workerDone.countDown();
      await manager.prepareDetach();
    }
  });

  it("resolves onNewLoader on another thread while the current thread is inside use()", async () => {
    const suffix = `${Date.now()}b`;
    const slowName = `com.frooky.test.SlowForDex${suffix}`;
    const targetName = `com.frooky.test.DexTarget${suffix}`;
    const missingName = `com.frooky.test.ProvidedByLateDex${suffix}`;
    const CountDownLatch = Java.use("java.util.concurrent.CountDownLatch");
    const TimeUnit = Java.use("java.util.concurrent.TimeUnit");
    const enteredUse = CountDownLatch.$new(1);
    const workerDone = CountDownLatch.$new(1);
    let slowCalls = 0;

    const target = registerTestClass({
      name: targetName,
      methods: { greet: { returnType: "java.lang.String", argumentTypes: [], implementation: () => "hi" } },
    });
    const BlockingLoader = registerTestClass({
      name: `com.frooky.test.BlockingDexTrigger${suffix}`,
      superClass: Java.use("java.lang.ClassLoader"),
      methods: {
        loadClass: [
          {
            returnType: "java.lang.Class",
            argumentTypes: ["java.lang.String", "boolean"],
            implementation: (name: string) => {
              if (name === slowName) {
                slowCalls++;
                enteredUse.countDown();
                workerDone.await(5, TimeUnit.SECONDS.value);
              }
              return null;
            },
          },
        ],
      },
    });
    const LateParent = registerTestClass({
      name: `com.frooky.test.LateDexParent${suffix}`,
      superClass: Java.use("java.lang.ClassLoader"),
      methods: {
        loadClass: [
          {
            returnType: "java.lang.Class",
            argumentTypes: ["java.lang.String", "boolean"],
            implementation: (name: string) => (name === missingName ? target.class : null),
          },
        ],
      },
    });
    const manager = createTestHookManager(stackTrace, frookyAgent);

    try {
      const [targetResolution, slowResolution] = await manager.resolveHooks([javaHook(missingName, "greet"), javaHook(slowName, "greet")]);
      expect(isWaiting(await targetResolution)).toBe(true);
      expect(isWaiting(await slowResolution)).toBe(true);

      const worker = runOnJavaThread(`com.frooky.test.NewLoaderWorker${suffix}`, () => {
        try {
          if (enteredUse.await(5, TimeUnit.SECONDS.value)) {
            Java.use("dalvik.system.PathClassLoader").$new("", LateParent.$new());
          }
        } finally {
          workerDone.countDown();
        }
      });

      // creating PathClassLoader enters onNewLoader() -> use(slowName, loader), delegating to BlockingLoader
      Java.use("dalvik.system.PathClassLoader").$new("", BlockingLoader.$new());
      worker.thread.join(5000);
      expect(worker.error()).toBeUndefined();
      expect(slowCalls).toBeGreaterThan(0);

      const resolved = await eventuallyWithin(targetResolution);
      expect(resolved).not.toBe("timeout");
      expect((resolved as JavaHook[])[0].method.holder.$className).toBe(missingName);
    } finally {
      workerDone.countDown();
      await manager.prepareDetach();
    }
  });
});
