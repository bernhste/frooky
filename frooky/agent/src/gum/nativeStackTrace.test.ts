import { canCompileCModule, describeWithCModule, onAndroid, untilHooked } from "../shared/testSupport";
import { formatNativeFrame, nativeStackFrames, requiresFuzzyBacktracer } from "./nativeStackTrace";

// kept alive for the whole file: the Interceptor may still touch a function after detach()
const cm = canCompileCModule ? new CModule("int identity (int n) { return n; }") : null!;

// calls a native function twice and returns the frames captured inside its hook, accurate and fuzzy
async function framesInNativeHook(limit: number): Promise<string[][]> {
  const results: string[][] = [];
  const listener = Interceptor.attach(cm.identity, {
    onEnter() {
      results.push(nativeStackFrames(this.context, limit), nativeStackFrames(this.context, limit, true), nativeStackFrames(this.context, 1, true));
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
describeWithCModule("nativeStackFrames()", () => {
  it("captures at most limit frames, formatted as 'symbol (module:address)', the same for repeated calls from the same site, also with only the fuzzy backtracer", async () => {
    const [first, fuzzy, singleFuzzy, second] = await framesInNativeHook(2);
    for (const frames of [first, fuzzy]) {
      expect(frames.length).toBeGreaterThan(0);
      expect(frames.length).toBeLessThan(3);
      for (const frame of frames) expect(frame).toMatch(/ \(.*:0x[0-9a-f]+\)$/);
    }
    expect(singleFuzzy).toHaveLength(1);
    expect(second).toEqual(first);
  });
});

describe("formatNativeFrame()", () => {
  const atoi = Module.getGlobalExportByName("atoi");

  it("names the function that a return address belongs to, with the address and, on Android, its offset", () => {
    const address = atoi.add(8);
    const { name, moduleName } = DebugSymbol.fromAddress(address);
    expect(name).toBe(onAndroid ? "atoi+0x8" : "atoi");
    expect(formatNativeFrame(address)).toBe(`${name} (${moduleName}:${address})`);
  });

  // The compiler puts nothing after a call that never returns, e.g. exit().
  it("doesn't name the next function if the call was the last instruction of its function", () => {
    const frame = formatNativeFrame(atoi);
    expect(frame).not.toMatch(/^atoi\b/);
    expect(frame.endsWith(`:${atoi})`)).toBe(true);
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
