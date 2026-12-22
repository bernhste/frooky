import Java from "frida-java-bridge";
import type { CallCounts } from "../../shared/hook/retiredCalls";
import { waitUntil } from "../../shared/testSupport";
import { installJavaHook } from "../javaBridgeWorkarounds";
import { countCalls, RetiredReplacements } from "./retiredReplacements";

const IDLE_MS = 50;

// a static method that is neither native nor an intrinsic
function toBinaryString(): Java.Method {
  return Java.use("java.lang.Integer").toBinaryString.overload("int");
}

// hooks `method` with a replacement that counts its calls in the returned CallCounts
function hook(method: Java.Method): CallCounts {
  const calls: CallCounts = { inFlight: 0, finished: 0 };
  installJavaHook(
    method,
    countCalls(calls, function (value: number): string {
      return method.call(this, value);
    }),
  );
  return calls;
}

describe("countCalls()", () => {
  it("counts a call as in flight while it runs and as finished once it returns or throws", () => {
    const calls: CallCounts = { inFlight: 0, finished: 0 };
    let inFlightDuringCall = -1;
    const implementation = countCalls(calls, function (fail: boolean) {
      inFlightDuringCall = calls.inFlight;
      if (fail) throw new Error("fails");
      return "returned";
    });

    expect(implementation.call(null as unknown as Java.Wrapper, false)).toBe("returned");
    expect(() => implementation.call(null as unknown as Java.Wrapper, true)).toThrow("fails");

    expect(inFlightDuringCall).toBe(1);
    expect(calls).toEqual({ inFlight: 0, finished: 2 });
  });
});

// CallCounts whose `checks` counts the idle checks of RetiredReplacements, which read `inFlight` once each.
// With `finishing`, every check sees one more finished call, as while threads keep leaving the replacement.
function observedCalls(inFlight = 0): CallCounts & { checks: number; finishing: boolean } {
  let finished = 0;
  const calls = {
    checks: 0,
    finishing: false,
    get inFlight() {
      calls.checks++;
      return inFlight;
    },
    set inFlight(value: number) {
      inFlight = value;
    },
    get finished() {
      if (calls.finishing) finished++;
      return finished;
    },
    set finished(value: number) {
      finished = value;
    },
  };
  return calls;
}

// until RetiredReplacements has checked `calls` `count` more times
function checksOf(calls: { checks: number }, count = 2): Promise<void> {
  const target = calls.checks + count;
  return waitUntil(() => calls.checks >= target, `${count} idle checks`);
}

describe("RetiredReplacements", () => {
  it("reverts the method and releases its replacement once no call has been in it for idleMs", async () => {
    const retired = new RetiredReplacements(IDLE_MS);
    const method = toBinaryString();
    const calls = hook(method);
    expect(Java.use("java.lang.Integer").toBinaryString(5)).toBe("101");

    retired.revert(method, calls);

    expect(method.implementation).toBeNull();
    expect(retired.size).toBe(1);
    await waitUntil(() => retired.size === 0, "the release of the replacement");
  });

  it("keeps a replacement while a call is in it", async () => {
    const retired = new RetiredReplacements(IDLE_MS);
    const method = toBinaryString();
    hook(method);
    // a thread still inside the replacement, e.g. blocked in the original method
    const calls = observedCalls(1);

    retired.revert(method, calls);
    await checksOf(calls);
    expect(retired.size).toBe(1);

    calls.inFlight--;
    calls.finished++;
    await waitUntil(() => retired.size === 0, "the release of the replacement");
  });

  it("keeps a replacement while calls keep finishing in it", async () => {
    const retired = new RetiredReplacements(IDLE_MS);
    const method = toBinaryString();
    hook(method);
    // threads that ART routed to the replacement before the revert, finishing one after another
    const calls = observedCalls();
    calls.finishing = true;

    retired.revert(method, calls);
    await checksOf(calls);
    expect(retired.size).toBe(1);

    calls.finishing = false;
    await waitUntil(() => retired.size === 0, "the release of the replacement");
  });

  it("releases what a replacement used once no call has been in it for idleMs, while the replacement stays installed", async () => {
    const retired = new RetiredReplacements(IDLE_MS);
    const calls = observedCalls(1);
    let released = 0;

    retired.releaseWhenIdle(calls, () => released++);
    await checksOf(calls);
    expect(released).toBe(0);

    calls.inFlight--;
    calls.finished++;
    await waitUntil(() => released > 0, "the release");
    expect(released).toBe(1);
    expect(retired.size).toBe(0);
  });
});
