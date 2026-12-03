import { sleepMilliseconds } from "../shared/utils";
import { nativeStackFrames, requiresFuzzyBacktracer } from "./nativeStackTrace";

// kept alive for the whole file: the Interceptor may still touch a function after detach()
const cm = new CModule("int identity (int n) { return n; }");

// Interceptor changes are only committed once no thread runs a JS callback, which can take a moment
// while the app keeps hitting other hooks (e.g. frida-java-bridge's), so call until the hook fires
async function untilHooked(call: () => void, fired: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !fired(); i++) {
    call();
    if (!fired()) await sleepMilliseconds(10);
  }
}

// calls a native function twice and returns the frames captured inside its hook, accurate and fuzzy
async function framesInNativeHook(limit: number): Promise<string[][]> {
  const results: string[][] = [];
  const listener = Interceptor.attach(cm.identity, {
    onEnter() {
      results.push(nativeStackFrames(this.context, limit), nativeStackFrames(this.context, limit, true));
    },
  });
  try {
    const identity = new NativeFunction(cm.identity, "int", ["int"]);
    await untilHooked(
      () => identity(0),
      () => results.length > 0,
    );
    results.length = 0;
    identity(1);
    identity(2);
  } finally {
    listener.detach();
  }
  return results;
}

// one hook for the whole file: attaching to the same function again after a detach can take a long
// time to be committed
describe("nativeStackFrames()", () => {
  it("captures at most limit frames, formatted as 'symbol (module:address)', the same for repeated calls from the same site, also with only the fuzzy backtracer", async () => {
    const [first, fuzzy, second] = await framesInNativeHook(2);
    for (const frames of [first, fuzzy]) {
      expect(frames.length).toBeGreaterThan(0);
      expect(frames.length).toBeLessThan(3);
      for (const frame of frames) expect(/ \(.*:0x[0-9a-f]+\)$/.test(frame)).toBeTruthy();
    }
    expect(second).toEqual(first);
  });
});

describe("requiresFuzzyBacktracer()", () => {
  it("returns true on linux arm64 with Frida >= 17.24.0", () => {
    expect(requiresFuzzyBacktracer("linux", "arm64", "17.24.0")).toBe(true);
    expect(requiresFuzzyBacktracer("linux", "arm64", "17.30.1")).toBe(true);
    expect(requiresFuzzyBacktracer("linux", "arm64", "17.30.1-dev.0")).toBe(true);
    expect(requiresFuzzyBacktracer("linux", "arm64", "18.0.0")).toBe(true);
  });

  it("returns false on older Frida versions, other architectures, or other platforms", () => {
    expect(requiresFuzzyBacktracer("linux", "arm64", "17.23.3")).toBe(false);
    expect(requiresFuzzyBacktracer("linux", "arm64", "16.7.0")).toBe(false);
    expect(requiresFuzzyBacktracer("linux", "x64", "17.30.1")).toBe(false);
    expect(requiresFuzzyBacktracer("darwin", "arm64", "17.30.1")).toBe(false);
    expect(requiresFuzzyBacktracer("linux", "arm64", "unknown")).toBe(false);
  });
});

export {};
