import type { Hook } from "../hook/hook";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../defaultValues";
import { closeCallGroup, mergeSameRecords, onCallGroupClosed, openCallGroup, openCallGroupOfThread } from "./callGroup";
import { HookEvent } from "./hookEvent";

function hookOf(hookFile?: string): Hook {
  return {
    hookSettings: DEFAULT_HOOK_SETTINGS,
    decoderSettings: DEFAULT_BASE_DECODER_SETTINGS,
    hookFile,
    hookFilesText: hookFile === undefined ? undefined : JSON.stringify([hookFile]),
  };
}

class SampleEvent extends HookEvent {
  readonly kind = "java";

  constructor(
    protected override readonly hook: Hook,
    value: unknown,
    name = "text",
  ) {
    super({ in: [{ type: "java.lang.String", name, value }], out: [] }, { type: "int", value: 1 });
  }

  protected targetFields(): Record<string, unknown> {
    return { javaClass: "com.example.Foo", method: "bar" };
  }

  describeTarget(): string {
    return "com.example.Foo.bar";
  }
}

const record = (event: HookEvent) => JSON.parse(event.toJsonText()) as Record<string, unknown>;

describe("mergeSameRecords()", () => {
  it("keeps one record for the events that say the same, with the hook file of each", () => {
    const [first, second, third] = [
      new SampleEvent(hookOf("rule-a"), "x"),
      new SampleEvent(hookOf("rules/b.yaml"), "x"),
      new SampleEvent(hookOf("rule-c"), "x"),
    ];

    const merged = mergeSameRecords([first, second, third], false, false);

    expect(merged).toEqual([first]);
    expect(first.hookFiles).toEqual(["rule-a", "rules/b.yaml", "rule-c"]);
    expect(record(first)).toEqual({
      id: first.id,
      timestamp: first.timestamp,
      type: "call",
      kind: "java",
      hookFiles: ["rule-a", "rules/b.yaml", "rule-c"],
      javaClass: "com.example.Foo",
      method: "bar",
      argsIn: [{ type: "java.lang.String", name: "text", value: "x" }],
      returnValue: { type: "int", value: 1 },
    });
  });

  it("keeps a record of its own for a hook that shows the call differently", () => {
    const same = [new SampleEvent(hookOf("rule-a"), "x"), new SampleEvent(hookOf("rule-b"), "x")];
    const renamed = new SampleEvent(hookOf("rule-c"), "x", "transformation");
    const otherValue = new SampleEvent(hookOf("rule-d"), "");

    const merged = mergeSameRecords([same[0], renamed, same[1], otherValue], false, false);

    expect(merged.map((event) => event.hookFiles)).toEqual([["rule-a", "rule-b"], ["rule-c"], ["rule-d"]]);
  });

  it("names a hook file once when two of its hooks record the call in the same way", () => {
    const merged = mergeSameRecords([new SampleEvent(hookOf("rule-a"), "x"), new SampleEvent(hookOf("rule-a"), "x")], false, false);

    expect(merged.map((event) => event.hookFiles)).toEqual([["rule-a"]]);
  });

  it("leaves a single event as it is, and an event of a hook without a hook file without the field", () => {
    const tagged = new SampleEvent(hookOf("rule-a"), "x");
    const untagged = new SampleEvent(hookOf(), "x");

    expect(mergeSameRecords([tagged], false, false)).toEqual([tagged]);
    expect(record(tagged).hookFiles).toEqual(["rule-a"]);
    expect("hookFiles" in record(untagged)).toBe(false);
  });

  it("keeps an event that can't be serialized apart", () => {
    const unserializable = {
      toJSON: () => {
        throw new Error("expected a pointer");
      },
    };
    const broken = [new SampleEvent(hookOf("rule-a"), unserializable), new SampleEvent(hookOf("rule-b"), unserializable)];

    expect(mergeSameRecords(broken, false, false)).toEqual(broken);
  });
});

describe("a call group", () => {
  const tid = Process.getCurrentThreadId();
  let closed: HookEvent[][];
  let previous: (events: HookEvent[]) => void;

  beforeEach(() => {
    closed = [];
    previous = onCallGroupClosed((events) => closed.push(events));
  });

  afterEach(() => {
    closeCallGroup(tid);
    onCallGroupClosed(previous);
  });

  it("collects the events of its thread until it is closed", () => {
    expect(openCallGroupOfThread()).toBeUndefined();
    expect(openCallGroup(tid)).toBe(true);
    const event = new SampleEvent(hookOf("rule-a"), "x");
    openCallGroupOfThread()!.push(event);
    expect(closed).toEqual([]);

    closeCallGroup(tid);

    expect(closed).toEqual([[event]]);
    expect(openCallGroupOfThread()).toBeUndefined();
  });

  it("isn't opened again by a hooked function that hook code of the group calls", () => {
    openCallGroup(tid);
    const outer = new SampleEvent(hookOf("rule-a"), "x");
    openCallGroupOfThread()!.push(outer);

    expect(openCallGroup(tid)).toBe(false);
    expect(openCallGroupOfThread()).toEqual([outer]);
  });

  it("of another thread doesn't collect the events of this one", () => {
    openCallGroup(tid + 1);
    try {
      expect(openCallGroupOfThread()).toBeUndefined();
    } finally {
      closeCallGroup(tid + 1);
    }
    expect(closed).toEqual([]);
  });
});
