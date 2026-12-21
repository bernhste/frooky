import { enterHookCode, guardHookCode, leaveHookCode } from "./hookCodeGuard";

describe("hookCodeGuard", () => {
  it("lets a thread enter hook code once until it leaves", () => {
    const tid = enterHookCode();
    try {
      expect(tid).toBe(Process.getCurrentThreadId());
      expect(enterHookCode()).toBeUndefined();
    } finally {
      leaveHookCode(tid!);
    }

    const again = enterHookCode();
    expect(again).toBe(Process.getCurrentThreadId());
    leaveHookCode(again!);
  });

  it("passes the arguments on and returns the result", () => {
    const errors: unknown[] = [];
    const guarded = guardHookCode(
      (a: number, b: number, c: number, d: number) => [a, b, c, d],
      (e) => errors.push(e),
    );

    expect(guarded(1, 2, 3, 4)).toEqual([1, 2, 3, 4]);
    expect(errors).toEqual([]);
  });

  it("skips a nested call on the same thread", () => {
    let innerCalls = 0;
    const ignoreError = () => {};
    const inner = guardHookCode(() => ++innerCalls, ignoreError);
    const outer = guardHookCode(() => inner(), ignoreError);

    expect(outer()).toBeUndefined();
    expect(innerCalls).toBe(0);
    expect(inner()).toBe(1);
  });

  it("reports an error and lets the thread enter again", () => {
    const errors: unknown[] = [];
    const guarded = guardHookCode(
      (fail: boolean) => {
        if (fail) throw new Error("failed");
        return "done";
      },
      (e) => errors.push(e),
    );

    expect(guarded(true)).toBeUndefined();
    expect(errors.map(String)).toEqual(["Error: failed"]);
    expect(guarded(false)).toBe("done");
  });
});

export {};
