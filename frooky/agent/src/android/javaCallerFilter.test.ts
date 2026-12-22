import Java from "frida-java-bridge";
import type { CallerFilter } from "../shared/frookySettings";
import { compileCallerFilter } from "../shared/hook/callerFilter";
import { readJavaStack } from "./androidStackTrace";
import { forgetMethods, hasMatchingCaller, nameOfFrame } from "./javaCallerFilter";
import { captureThrowable, stackMethods } from "./jni";

// Runs fn with a new stack of the main thread, which has Looper.loop().
function withMainStack<T>(fn: (throwable: NativePointer) => T): Promise<T> {
  return new Promise((resolve, reject) =>
    Java.scheduleOnMainThread(() => {
      const throwable = captureThrowable();
      try {
        resolve(fn(throwable));
      } catch (e) {
        reject(e);
      } finally {
        Java.vm.getEnv().deleteGlobalRef(throwable);
      }
    }),
  );
}

// Whether the filter matches a caller on a new stack, and whether the text of the stack was read for it.
function check(filter: CallerFilter): Promise<[found: boolean | undefined, readText: boolean]> {
  return withMainStack((throwable) => {
    let readText = false;
    const found = hasMatchingCaller(throwable, compileCallerFilter(filter), (unread) => {
      readText = true;
      return readJavaStack(unread).frames;
    });
    return [found, readText];
  });
}

describe("stackMethods()", () => {
  it("has one method per frame of the text, and the same one for the same name on another stack", async () => {
    const read = () => withMainStack((throwable) => ({ methods: stackMethods(throwable)!, names: readJavaStack(throwable).frames.map(nameOfFrame) }));
    const [first, second] = [await read(), await read()];

    expect(first.names).toContain("android.os.Looper.loop");
    expect(first.methods).toHaveLength(first.names.length);
    const loopOf = ({ methods, names }: typeof first) => methods[names.indexOf("android.os.Looper.loop")];
    expect(loopOf(first)).toBe(loopOf(second));
  });

  it("has none once the text of the stack was read", async () => {
    const methods = await withMainStack((throwable) => {
      readJavaStack(throwable);
      return stackMethods(throwable);
    });
    expect(methods).toBeUndefined();
  });
});

describe("hasMatchingCaller()", () => {
  beforeEach(() => forgetMethods());

  it("reads the text of a stack only until it knows the methods on it, also for another filter", async () => {
    const loop = { equals: "android.os.Looper.loop" };
    expect(await check(loop)).toEqual([true, true]);
    expect(await check(loop)).toEqual([true, false]);
    expect(await check({ contains: "matches.nothing" })).toEqual([false, false]);
    expect(await check({ startsWith: "android.app.ActivityThread." })).toEqual([true, false]);
  });

  it("reads the text again after forgetMethods()", async () => {
    const loop = { equals: "android.os.Looper.loop" };
    await check(loop);
    forgetMethods();
    expect(await check(loop)).toEqual([true, true]);
  });

  it("leaves out the innermost frame, the hooked method of a Java hook", async () => {
    const innermost = await withMainStack((throwable) => nameOfFrame(readJavaStack(throwable).frames[0]));
    expect(await check({ equals: innermost })).toEqual([false, true]);
    expect(await check({ equals: innermost })).toEqual([false, false]);
  });

  it("checks the text if the methods of the stack can't be read", async () => {
    const found = await withMainStack((throwable) => {
      const { frames } = readJavaStack(throwable);
      return hasMatchingCaller(throwable, compileCallerFilter({ equals: "android.os.Looper.loop" }), () => frames);
    });
    expect(found).toBe(true);
  });
});
