import Java from "frida-java-bridge";
import { makeMethodMangler } from "frida-java-bridge/lib/android.js";
import { logger } from "../shared/logger";
import { registerTestClass } from "./decoders/utils/registerTestClass";
import { RetiredReplacements } from "./hook/retiredReplacements";
import { asFrooky, trackScriptReplacements } from "./scriptReplacements";

const TARGET = "java.lang.Long.toOctalString";
const OTHER_TARGET = "java.lang.Long.toHexString";
const retiredReplacements = new RetiredReplacements();

// Long.toOctalString(long) and Long.toHexString(long), with `implementation` set by a -l script or, in asFrooky(), by frooky
function toOctalString(): Java.Method {
  return Java.use("java.lang.Long").toOctalString;
}

function toHexString(): Java.Method {
  return Java.use("java.lang.Long").toHexString;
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

function hookAsScript(result: string): void {
  toOctalString().implementation = () => result;
}

function hookAsFrooky(result: string): void {
  asFrooky(TARGET, () => (toOctalString().implementation = () => result));
}

function unhookAsFrooky(): void {
  asFrooky(TARGET, () => retiredReplacements.revert(toOctalString(), { inFlight: 0, finished: 0 }));
}

describe("trackScriptReplacements()", () => {
  let warnSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    trackScriptReplacements();
    warnSpy = spyOn(logger, "warn");
  });

  afterEach(() => {
    warnSpy.mockRestore();
    toOctalString().implementation = null;
    toHexString().implementation = null;
  });

  it("warns when frooky hooks a method a -l script hooked, whose hook frooky's then replaces", () => {
    hookAsScript("script");
    hookAsFrooky("frooky");

    expect(String(toOctalString().call(Java.use("java.lang.Long"), 8))).toBe("frooky");
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(warnSpy.mock.calls[0][0])).toContain(`${TARGET} is also hooked by a -l script`);
  });

  it("warns when a -l script hooks a method frooky hooked, whose hook the script's then replaces", () => {
    hookAsFrooky("frooky");
    hookAsScript("script");

    expect(String(toOctalString().call(Java.use("java.lang.Long"), 8))).toBe("script");
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(warnSpy.mock.calls[0][0])).toContain(`A -l script hooks ${TARGET}, which frooky hooks too`);
  });

  it("doesn't warn for a method only frooky hooks, or after the -l script unhooked it", () => {
    hookAsFrooky("frooky");
    unhookAsFrooky();
    hookAsScript("script");
    toOctalString().implementation = null;
    hookAsFrooky("frooky");

    expect(warnSpy).toHaveBeenCalledTimes(0);
  });

  it("isolates asFrooky() attribution per thread across concurrent replacements", () => {
    const CountDownLatch = Java.use("java.util.concurrent.CountDownLatch");
    const TimeUnit = Java.use("java.util.concurrent.TimeUnit");
    const enteredAsFrooky = CountDownLatch.$new(1);
    const scriptHooked = CountDownLatch.$new(1);

    const worker = runOnJavaThread(`com.frooky.test.ScriptReplaceWorker${Date.now()}`, () => {
      try {
        if (enteredAsFrooky.await(5, TimeUnit.SECONDS.value)) {
          toHexString().implementation = () => "script-hex";
        }
      } finally {
        scriptHooked.countDown();
      }
    });

    try {
      asFrooky(TARGET, () => {
        enteredAsFrooky.countDown();
        scriptHooked.await(5, TimeUnit.SECONDS.value);
        toOctalString().implementation = () => "frooky-octal";
      });
      worker.thread.join(5000);
    } finally {
      scriptHooked.countDown();
    }

    expect(worker.error()).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledTimes(0);

    // frooky now hooks OTHER_TARGET, which the worker hooked as a -l script while TARGET was inside asFrooky()
    asFrooky(OTHER_TARGET, () => (toHexString().implementation = () => "frooky-hex"));
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(warnSpy.mock.calls[0][0])).toContain(`${OTHER_TARGET} is also hooked by a -l script`);
  });

  it("preserves lastReverted per thread when another thread replaces a method in between", () => {
    const CountDownLatch = Java.use("java.util.concurrent.CountDownLatch");
    const TimeUnit = Java.use("java.util.concurrent.TimeUnit");
    const hexMethod = toHexString();
    asFrooky(OTHER_TARGET, () => (hexMethod.implementation = () => "frooky-hex"));
    expect(warnSpy).toHaveBeenCalledTimes(0);

    const revertedHex = CountDownLatch.$new(1);
    const replacedOctal = CountDownLatch.$new(1);
    const prototype = Object.getPrototypeOf(makeMethodMangler(hexMethod.handle)) as {
      revert(...args: unknown[]): unknown;
    };
    const trackedRevert = prototype.revert;
    const hexKey = hexMethod.handle.toString();
    let pausedOnce = false;
    prototype.revert = function (this: { methodId: NativePointer }, ...args: unknown[]) {
      const result = trackedRevert.apply(this, args);
      if (!pausedOnce && this.methodId.toString() === hexKey) {
        pausedOnce = true;
        revertedHex.countDown();
        replacedOctal.await(5, TimeUnit.SECONDS.value);
      }
      return result;
    };

    try {
      // replaces frooky's hook through the same Method wrapper: frida-java-bridge calls revert(), then replace()
      const worker = runOnJavaThread(`com.frooky.test.SameWrapperWorker${Date.now()}`, () => {
        hexMethod.implementation = () => "script-hex";
      });
      try {
        expect(revertedHex.await(5, TimeUnit.SECONDS.value)).toBe(true);
        // another thread replaces a different method between the worker's revert() and replace()
        hookAsFrooky("frooky-octal");
      } finally {
        replacedOctal.countDown();
      }
      worker.thread.join(5000);
      expect(worker.error()).toBeUndefined();
    } finally {
      prototype.revert = trackedRevert;
      replacedOctal.countDown();
    }

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(warnSpy.mock.calls[0][0])).toContain(`A -l script hooks ${OTHER_TARGET}, which frooky hooks too`);
  });

  it("restores the outer target after a nested asFrooky() call", () => {
    asFrooky(TARGET, () => {
      asFrooky(OTHER_TARGET, () => (toHexString().implementation = () => "frooky-hex"));
      toOctalString().implementation = () => "frooky-octal";
    });
    expect(warnSpy).toHaveBeenCalledTimes(0);

    hookAsScript("script-octal");
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(warnSpy.mock.calls[0][0])).toContain(`A -l script hooks ${TARGET}, which frooky hooks too`);
  });
});
