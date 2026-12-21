import { AgentContext } from "../../shared/hook/agentContext";
import { Decoder } from "../../shared/decoders/baseDecoder";
import { DecodedValue } from "../../shared/decoders/decodedValue";
import { DecoderArgValues } from "../../shared/decoders/decoderArgs";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../../shared/defaultValues";
import { DecoderSettings, HookSettings, SetValue } from "../../shared/frookySettings";
import { InputParam, normalizeInputParams, normalizeInputReturn } from "../../shared/inputParsing/inputDecodableTypes";
import { InputReturn } from "../../shared/inputParsing/inputDecodableTypes";
import { Resolution } from "../../shared/hook/hookManager";
import { logger } from "../../shared/logger";
import { PlatformStackTrace } from "../../shared/platformStackTrace";
import { canCompileCModule, describeWithCModule, LIBC } from "../../shared/testSupport";
import { NativeHook } from "./nativeHook";
import { NativeHookEvent } from "./nativeHookEvent";
import { NativeHookManager } from "./nativeHookManager";
import { BitsSource, JavaReferenceBuilder, nativeSetValue, NativeSetValue } from "./nativeSetValue";

const stackTrace: PlatformStackTrace = { build: () => ({ javaStackTrace: [], nativeStackTrace: [] }) };

// Module level, because the Interceptor may still touch the code after detach().
const cm = canCompileCModule
  ? new CModule(`
  int echo_int (int v) { return v; }
  unsigned char echo_uchar (unsigned char v) { return v; }
  int echo_bool (int v) { return v ? 1 : 0; }
  long long echo_int64 (long long v) { return v; }
  double echo_double (double v) { return v; }
  float echo_float (float v) { return v; }
  int echo_pointer_is_null (const void *p) { return p == 0; }
  // Returns the first two bytes of the buffer the caller passed, to show what a write put there.
  int first_two (const unsigned char *buf) { return (buf[0] << 8) | buf[1]; }
  // Like read(2): fills the caller's buffer and returns how many bytes.
  int fill_abc (char *buf, int len) { for (int i = 0; i < 3; i++) buf[i] = 'a' + i; return 3; }
  int negate_first (unsigned char *buf) { int first = buf[0]; buf[0] ^= 0xff; return first; }
  static const void *compared;
  int compare_equal (const void *a, const void *b) { compared = a; return 0; }
  const void *last_compared (void) { return compared; }
  int fill_both (unsigned char *a, unsigned char *b) { a[0] = 0x77; b[0] = 0x66; return 0; }
  // Nine integers: the last ones are on the stack on every supported architecture.
  int ninth_int (int a, int b, int c, int d, int e, int f, int g, int h, int i) { return i; }
`)
  : null!;

// Can't decode the value that a test sets.
class FailingNativeHookManager extends NativeHookManager {
  protected decodeValue(decoder: Decoder<NativePointer>, value: NativePointer, what: string, args?: DecoderArgValues): DecodedValue {
    if (value.equals(ptr(99))) throw new Error("can't decode 99");
    return super.decodeValue(decoder, value, what, args);
  }
}

async function setup(Manager = NativeHookManager) {
  const events: NativeHookEvent[] = [];
  const agent = { addEventToLog: (event: NativeHookEvent) => events.push(event) } as unknown as AgentContext;
  const manager = new Manager(stackTrace, agent);
  const installed: NativeHook[] = [];
  // A resolved hook of a real export, whose address is then pointed at the CModule's function.
  const [base] = (await manager.resolveHooks([
    { module: LIBC, symbol: "atoi", hookSettings: DEFAULT_HOOK_SETTINGS, decoderSettings: DEFAULT_BASE_DECODER_SETTINGS },
  ])) as Resolution<NativeHook[] | null>[];
  const resolved = (await base) as NativeHook[];

  function hookAt(symbol: string, params?: InputParam[], returns?: InputReturn, hookSettings: Partial<HookSettings> = {}): void {
    const hook: NativeHook = {
      ...resolved[0],
      symbolName: symbol,
      address: cm[symbol],
      params: params ? normalizeInputParams(params) : undefined,
      returns: returns ? normalizeInputReturn(returns) : undefined,
      hookSettings: { ...DEFAULT_HOOK_SETTINGS, ...hookSettings },
    };
    installed.push(hook);
    manager.registerHooks([hook]);
  }

  function cleanup() {
    manager.unregisterHooks(installed);
  }

  return { manager, events, hookAt, cleanup };
}

const returnSettings = (settings: DecoderSettings): DecoderSettings => ({ ...DEFAULT_DECODER_SETTINGS, ...settings });

describeWithCModule("NativeHookManager with 'set'", () => {
  it("sets an int argument, so the function returns it", async () => {
    const { events, hookAt, cleanup } = await setup();
    hookAt("echo_int", [["int", "v", { set: 7 }]], "int");
    try {
      const echo = new NativeFunction(cm.echo_int, "int", ["int"]);
      expect(echo(42)).toBe(7);
      expect(events[0].argsIn).toEqual([{ type: "int", name: "v", originalValue: 42, value: 7 }]);
    } finally {
      cleanup();
    }
  });

  it("checks the range of the C type", async () => {
    const { hookAt, cleanup } = await setup();
    const warnSpy = spyOn(logger, "warn");
    try {
      hookAt("echo_uchar", [["unsigned char", "v", { set: 300 }]], "int");
      const messages = warnSpy.mock.calls.map(([message]) => String(message));
      expect(messages.some((message) => message.includes("out of the range 0 to 255"))).toBe(true);
    } finally {
      warnSpy.mockRestore();
      cleanup();
    }
  });

  it("sets a double argument", async () => {
    const { hookAt, cleanup } = await setup();
    hookAt("echo_double", [["double", "v", { set: 0.5 }]], "double");
    try {
      const echo = new NativeFunction(cm.echo_double, "double", ["double"]);
      expect(echo(3.25)).toBe(0.5);
    } finally {
      cleanup();
    }
  });

  it("sets a float argument", async () => {
    const { hookAt, cleanup } = await setup();
    hookAt("echo_float", [["float", "v", { set: 0.5 }]], "float");
    try {
      const echo = new NativeFunction(cm.echo_float, "float", ["float"]);
      expect(echo(3.25)).toBe(0.5);
    } finally {
      cleanup();
    }
  });

  it("sets a pointer to NULL", async () => {
    const { hookAt, cleanup } = await setup();
    hookAt("echo_pointer_is_null", [["const void *", "p", { set: null }]], "int");
    try {
      const echo = new NativeFunction(cm.echo_pointer_is_null, "int", ["pointer"]);
      expect(echo(Memory.allocUtf8String("x"))).toBe(1);
    } finally {
      cleanup();
    }
  });

  it("reports a value a pointer can't take", async () => {
    const { hookAt, cleanup } = await setup();
    const warnSpy = spyOn(logger, "warn");
    try {
      hookAt("echo_pointer_is_null", [["const void *", "p", { set: 7 }]], "int");
      const messages = warnSpy.mock.calls.map(([message]) => String(message));
      expect(messages.some((message) => message.includes("a pointer takes text, bytes, a list of numbers or '~' (NULL)"))).toBe(true);
    } finally {
      warnSpy.mockRestore();
      cleanup();
    }
  });

  it("replaces the return value", async () => {
    const { events, hookAt, cleanup } = await setup();
    hookAt("echo_int", [["int", "v"]], ["int", { set: 99 }] as unknown as InputReturn);
    try {
      const echo = new NativeFunction(cm.echo_int, "int", ["int"]);
      expect(echo(42)).toBe(99);
      expect(events[0].returnValue).toEqual({ type: "int", originalValue: 42, value: 99 });
    } finally {
      cleanup();
    }
  });

  it("records the call if it can't decode the new return value", async () => {
    const { events, hookAt, cleanup } = await setup(FailingNativeHookManager);
    hookAt("echo_int", [["int", "v"]], ["int", { set: 99 }] as unknown as InputReturn);
    try {
      const echo = new NativeFunction(cm.echo_int, "int", ["int"]);
      expect(echo(42)).toBe(99);
      expect(events.map((event) => event.returnValue)).toEqual([{ type: "int", originalValue: 42, value: undefined }]);
    } finally {
      cleanup();
    }
  });

  it("replaces a double return value", async () => {
    const { hookAt, cleanup } = await setup();
    hookAt("echo_double", [["double", "v"]], ["double", { set: 1.5 }] as unknown as InputReturn);
    try {
      const echo = new NativeFunction(cm.echo_double, "double", ["double"]);
      expect(echo(3.25)).toBe(1.5);
    } finally {
      cleanup();
    }
  });

  it("sets an argument the caller passed on the stack", async () => {
    const { hookAt, cleanup } = await setup();
    const ints: InputParam[] = ["int", "int", "int", "int", "int", "int", "int", "int", ["int", "ninth", { set: 5 }]];
    hookAt("ninth_int", ints, "int");
    try {
      const ninth = new NativeFunction(cm.ninth_int, "int", ["int", "int", "int", "int", "int", "int", "int", "int", "int"]);
      expect(ninth(1, 2, 3, 4, 5, 6, 7, 8, 9)).toBe(5);
    } finally {
      cleanup();
    }
  });

  it("points an argument at bytes of frooky's own", async () => {
    const { events, hookAt, cleanup } = await setup();
    hookAt("first_two", [["const unsigned char *", "buf", { set: { hex: "0x0f23" }, decoder: "hex" }]], "int");
    try {
      const buffer = Memory.alloc(8);
      buffer.writeByteArray([1, 2, 3, 4]);
      const firstTwo = new NativeFunction(cm.first_two, "int", ["pointer"]);
      expect(firstTwo(buffer)).toBe(0x0f23);
      // The caller's own buffer stays as it was.
      expect(buffer.readByteArray(4)).toEqual(new Uint8Array([1, 2, 3, 4]).buffer);
      expect(events[0].argsIn?.[0].originalValue).toBe("0x01020304");
      expect(events[0].argsIn?.[0].value).toBe("0x0f23");
    } finally {
      cleanup();
    }
  });

  it("points an argument at text with its terminator", async () => {
    const { hookAt, cleanup } = await setup();
    hookAt("first_two", [["const unsigned char *", "buf", { set: "AB" }]], "int");
    try {
      const buffer = Memory.alloc(8);
      buffer.writeByteArray([1, 2, 3, 4]);
      const firstTwo = new NativeFunction(cm.first_two, "int", ["pointer"]);
      expect(firstTwo(buffer)).toBe(0x4142);
    } finally {
      cleanup();
    }
  });

  it("writes into the buffer the caller passed with 'direction: inout'", async () => {
    const { events, hookAt, cleanup } = await setup();
    hookAt("first_two", [["const unsigned char *", "buf", { direction: "inout", set: { hex: "0x0f23" }, decoder: "hex" }]], "int");
    try {
      const buffer = Memory.alloc(8);
      buffer.writeByteArray([1, 2, 3, 4]);
      const firstTwo = new NativeFunction(cm.first_two, "int", ["pointer"]);
      expect(firstTwo(buffer)).toBe(0x0f23);
      // The set only replaces the bytes it has; the rest of the buffer stays.
      expect(events[0].argsIn?.[0].originalValue).toBe("0x01020304");
      expect(events[0].argsIn?.[0].value).toBe("0x0f230304");
    } finally {
      cleanup();
    }
  });

  it("writes into an out buffer after the call, so the caller reads it", async () => {
    const { events, hookAt, cleanup } = await setup();
    hookAt(
      "fill_abc",
      [
        ["char *", "buf", { direction: "out", set: "xyz", decoder: "string" }],
        ["int", "len"],
      ],
      "int",
    );
    try {
      const buffer = Memory.alloc(16);
      const fill = new NativeFunction(cm.fill_abc, "int", ["pointer", "int"]);
      expect(fill(buffer, 16)).toBe(3);
      expect(buffer.readUtf8String()).toBe("xyz");
      expect(events[0].argsOut?.[0].originalValue).toBe("abc");
      expect(events[0].argsOut?.[0].value).toBe("xyz");
    } finally {
      cleanup();
    }
  });

  it("ignores 'set' of a pointer itself on an out parameter", async () => {
    const { hookAt, cleanup } = await setup();
    const warnSpy = spyOn(logger, "warn");
    try {
      hookAt(
        "fill_abc",
        [
          ["char *", "buf", { direction: "out", set: null }],
          ["int", "len"],
        ],
        "int",
      );
      const messages = warnSpy.mock.calls.map(([message]) => String(message));
      expect(messages.some((message) => message.includes("no effect with 'direction: out'"))).toBe(true);
    } finally {
      warnSpy.mockRestore();
      cleanup();
    }
  });

  // qsort() calls the comparison function from the C library.
  function sortTwo(compare: NativePointer): NativePointer {
    const qsort = new NativeFunction(Process.getModuleByName(LIBC).getExportByName("qsort"), "void", ["pointer", "size_t", "size_t", "pointer"]);
    const values = Memory.alloc(8);
    qsort(values, 2, 4, compare);
    return values;
  }

  it("sets an argument of the calls a callerFilter matches", async () => {
    const { events, hookAt, cleanup } = await setup();
    const callerFilter = { equals: LIBC };
    hookAt("compare_equal", [["const void *", "a", { set: null }], "const void *"], "int", { callerFilter });
    try {
      const values = sortTwo(cm.compare_equal);
      const lastCompared = new NativeFunction(cm.last_compared, "pointer", []);
      expect(lastCompared().isNull()).toBe(true);
      expect(events).toHaveLength(1);
      new NativeFunction(cm.compare_equal, "int", ["pointer", "pointer"])(values, values);
      expect(lastCompared()).toEqual(values);
      expect(events).toHaveLength(1);
    } finally {
      cleanup();
    }
  });

  it("sets the return value of the calls a callerFilter matches", async () => {
    const { events, hookAt, cleanup } = await setup();
    hookAt("compare_equal", undefined, ["int", { set: 5 }] as unknown as InputReturn, { callerFilter: { equals: LIBC } });
    try {
      sortTwo(cm.compare_equal);
      expect(events.map((event) => event.returnValue)).toEqual([{ type: "int", originalValue: 0, value: 5 }]);
      expect(new NativeFunction(cm.compare_equal, "int", ["pointer", "pointer"])(NULL, NULL)).toBe(0);
    } finally {
      cleanup();
    }
  });

  it("shows every hook of a function the values of the caller and of the function", async () => {
    const { events, hookAt, cleanup } = await setup();
    hookAt("echo_int", [["int", "v", { set: 7 }]], ["int", { set: 100 }] as unknown as InputReturn);
    hookAt("echo_int", [["int", "v", { argFilter: { equals: 42 } }]], "int");
    hookAt("echo_int", [["int", "v", { set: 8 }]], ["int", { set: 200 }] as unknown as InputReturn);
    try {
      expect(new NativeFunction(cm.echo_int, "int", ["int"])(42)).toBe(200);
      expect(events).toHaveLength(3);
      const byArg = (value: number) => events.find((event) => event.argsIn?.[0].value === value)!;
      expect(byArg(7).argsIn?.[0].originalValue).toBe(42);
      expect(byArg(8).argsIn?.[0].originalValue).toBe(42);
      expect(byArg(42).argsIn).toEqual([{ type: "int", name: "v", value: 42 }]);
      // The function got the value of the last hook.
      expect(byArg(42).returnValue).toEqual({ type: "int", value: 8 });
      expect(byArg(7).returnValue).toEqual({ type: "int", originalValue: 8, value: 100 });
      expect(byArg(8).returnValue).toEqual({ type: "int", originalValue: 8, value: 200 });
    } finally {
      cleanup();
    }
  });

  it("gives every call the same bytes, also if the function changes them", async () => {
    const { hookAt, cleanup } = await setup();
    hookAt("negate_first", [["unsigned char *", "buf", { set: { hex: "01" } }]], "int");
    try {
      const negateFirst = new NativeFunction(cm.negate_first, "int", ["pointer"]);
      const buffer = Memory.alloc(4);
      expect([negateFirst(buffer), negateFirst(buffer), negateFirst(buffer)]).toEqual([1, 1, 1]);
    } finally {
      cleanup();
    }
  });

  it("shows an 'inout' value after the call without a 'set' that was written before it", async () => {
    const { events, hookAt, cleanup } = await setup();
    const settings = { decoder: "hex", slice: { length: 1 } } as const;
    hookAt(
      "fill_both",
      [
        ["unsigned char *", "a", { ...settings, direction: "inout", set: { hex: "01" } }],
        ["unsigned char *", "b", { ...settings, direction: "out", set: { hex: "02" } }],
      ],
      "int",
    );
    try {
      new NativeFunction(cm.fill_both, "int", ["pointer", "pointer"])(Memory.alloc(4), Memory.alloc(4));
      expect(events[0].argsIn).toEqual([{ type: "unsigned char *", name: "a", originalValue: "0x00", value: "0x01" }]);
      expect(events[0].argsOut).toEqual([
        { type: "unsigned char *", name: "a", value: "0x77" },
        { type: "unsigned char *", name: "b", originalValue: "0x66", value: "0x02" },
      ]);
    } finally {
      cleanup();
    }
  });

  it("sets an argument of a function without a declared return value", async () => {
    const { events, hookAt, cleanup } = await setup();
    hookAt("echo_int", [["int", "v", { set: 7 }]]);
    try {
      expect(new NativeFunction(cm.echo_int, "int", ["int"])(42)).toBe(7);
      expect(events.map((event) => event.argsIn)).toEqual([[{ type: "int", name: "v", originalValue: 42, value: 7 }]]);
    } finally {
      cleanup();
    }
  });

  it("sets a large 64-bit integer exactly", async () => {
    const { events, hookAt, cleanup } = await setup();
    const set = { $integer: "9007199254740993" };
    hookAt("echo_int64", [["int64_t", "v", { set }]], "int64_t");
    try {
      const echo = new NativeFunction(cm.echo_int64, "int64", ["int64"]);
      expect(echo(1).toString()).toBe("9007199254740993");
      expect(events[0].argsIn?.[0].value).toBe("9007199254740993");
    } finally {
      cleanup();
    }
  });
});

describe("nativeSetValue()", () => {
  const valueOf = (type: string, set: SetValue, build?: JavaReferenceBuilder) => nativeSetValue(normalizeInputParams([type])[0], set, build);
  const bitsOf = (value: NativeSetValue) => (value as { bits: BitsSource }).bits();
  const bytesOf = (type: string, set: SetValue) => Array.from((valueOf(type, set) as { bytes: Uint8Array }).bytes);

  it("writes a list in the width of the element type, with large integers exactly", () => {
    expect(bytesOf("uint8_t *", [0, 255])).toEqual([0, 255]);
    expect(bytesOf("char *", [-1, 200])).toEqual([255, 200]);
    expect(bytesOf("int16_t *", [-2])).toEqual([254, 255]);
    expect(bytesOf("uint64_t *", [{ $integer: "18446744073709551614" }])).toEqual([254, 255, 255, 255, 255, 255, 255, 255]);
  });

  it("rejects an element that doesn't fit its type", () => {
    expect(() => valueOf("uint8_t *", [300])).toThrow("can't set an element of uint8_t * to 300: is out of the range 0 to 255");
    expect(() => valueOf("int *", [5000000000])).toThrow("is out of the range");
  });

  it("takes text only for a pointer to characters or bytes", () => {
    expect(bytesOf("const char *", "ab")).toEqual([97, 98, 0]);
    expect(bytesOf("void *", "ab")).toEqual([97, 98, 0]);
    for (const type of ["char **", "int *", "double *"]) expect(() => valueOf(type, "ab")).toThrow("only a pointer to characters or bytes");
    expect(bytesOf("int *", { hex: "01020304" })).toEqual([1, 2, 3, 4]);
  });

  it("sets every pointer to NULL, also one to a type it doesn't know", () => {
    for (const type of ["FILE *", "char **", "jstring", "jobject"]) expect(bitsOf(valueOf(type, null))).toEqual(NULL);
  });

  it("builds a Java string or byte array for every call, and no other Java object", () => {
    const built: (string | Uint8Array)[] = [];
    const build = (value: string | Uint8Array) => ptr(built.push(value));
    const text = valueOf("jstring", "text", build);
    expect([bitsOf(text), bitsOf(text)]).toEqual([ptr(1), ptr(2)]);
    expect(bitsOf(valueOf("jbyteArray", { hex: "00ff" }, build))).toEqual(ptr(3));
    expect(built).toEqual(["text", "text", new Uint8Array([0, 255])]);
    expect(() => valueOf("jstring", "text")).toThrow("needs text or '~'");
    expect(() => valueOf("jstring", { hex: "00" }, build)).toThrow("needs text or '~'");
    expect(() => valueOf("jbyteArray", "text", build)).toThrow("needs { hex: ... }, { base64: ... } or '~'");
    expect(() => valueOf("jobject", "text", build)).toThrow("can only set it to '~'");
  });
});
