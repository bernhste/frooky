import { FrookyAgent } from "../../FrookyAgent";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../../shared/defaultValues";
import { DecoderSettings } from "../../shared/frookySettings";
import { InputParam, normalizeInputParams, normalizeInputReturn } from "../../shared/inputParsing/inputDecodableTypes";
import { InputReturn } from "../../shared/inputParsing/inputDecodableTypes";
import { Resolution } from "../../shared/hook/hookManager";
import { logger } from "../../shared/logger";
import { PlatformStackTrace } from "../../shared/platformStackTrace";
import { canCompileCModule, describeWithCModule, LIBC } from "../../shared/testSupport";
import { NativeHook } from "./nativeHook";
import { NativeHookEvent } from "./nativeHookEvent";
import { NativeHookManager } from "./nativeHookManager";

const stackTrace: PlatformStackTrace = { build: () => ({ javaStackTrace: [], nativeStackTrace: [] }) };

// Module level, because the Interceptor may still touch the code after detach().
const cm = canCompileCModule
  ? new CModule(`
  int echo_int (int v) { return v; }
  unsigned char echo_uchar (unsigned char v) { return v; }
  int echo_bool (int v) { return v ? 1 : 0; }
  double echo_double (double v) { return v; }
  float echo_float (float v) { return v; }
  int echo_pointer_is_null (const void *p) { return p == 0; }
  // Returns the first two bytes of the buffer the caller passed, to show what a write put there.
  int first_two (const unsigned char *buf) { return (buf[0] << 8) | buf[1]; }
  // Like read(2): fills the caller's buffer and returns how many bytes.
  int fill_abc (char *buf, int len) { for (int i = 0; i < 3; i++) buf[i] = 'a' + i; return 3; }
  // Nine integers: the last ones are on the stack on every supported architecture.
  int ninth_int (int a, int b, int c, int d, int e, int f, int g, int h, int i) { return i; }
`)
  : null!;

async function setup() {
  const events: NativeHookEvent[] = [];
  const agent = { addEventToLog: (event: NativeHookEvent) => events.push(event) } as unknown as FrookyAgent;
  const manager = new NativeHookManager(stackTrace, agent);
  const installed: NativeHook[] = [];
  // A resolved hook of a real export, whose address is then pointed at the CModule's function.
  const [base] = (await manager.resolveHooks([
    { module: LIBC, symbol: "atoi", hookSettings: DEFAULT_HOOK_SETTINGS, decoderSettings: DEFAULT_BASE_DECODER_SETTINGS },
  ])) as Resolution<NativeHook[] | null>[];
  const resolved = (await base) as NativeHook[];

  function hookAt(symbol: string, params?: InputParam[], returns?: InputReturn): void {
    const hook: NativeHook = {
      ...resolved[0],
      symbolName: symbol,
      address: cm[symbol],
      params: params ? normalizeInputParams(params) : undefined,
      returns: returns ? normalizeInputReturn(returns) : undefined,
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
      expect(events[0].argsIn).toEqual([{ type: "int", name: "v", originalValue: 42, setValue: 7 }]);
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
      expect(events[0].returnValue).toEqual({ type: "int", originalValue: 42, setValue: 99 });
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
      expect(events[0].argsIn?.[0].setValue).toBe("0x0f23");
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
      expect(events[0].argsIn?.[0].setValue).toBe("0x0f230304");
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
      expect(events[0].argsOut?.[0].setValue).toBe("xyz");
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
});
