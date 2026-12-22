import type { AgentContext } from "../../shared/hook/agentContext";
import { DEFAULT_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../../shared/defaultValues";
import type { HookSettings } from "../../shared/frookySettings";
import { normalizeInputParams, normalizeInputReturn } from "../../shared/inputParsing/inputDecodableTypes";
import type { InputParamSettings } from "../../shared/inputParsing/inputSettings";
import type { NativeSymbolHookDeclaration } from "../../shared/hook/hookDeclaration";
import type { KnownLibrary } from "../knownFunctions";
import type { NativeHook } from "./nativeHook";
import type { NativeHookEvent } from "./nativeHookEvent";
import { NativeHookManager } from "./nativeHookManager";
import { describeWithCModule, itOnIos, LIBC, untilHooked } from "../../shared/testSupport";
import { stackTrace, cm, cmErrno, resultsOf, nativeHook } from "./nativeHookTestSupport";

describe("NativeHookManager", () => {
  // installs a real Interceptor hook on libc's atoi() and calls it from the test; other threads of
  // the host process may call it too, so this only asserts on calls from before/after the detach
  describeWithCModule("registerHooks() / unregisterHooks()", () => {
    it("decodes out parameters in onLeave without accessing invalidated InvocationArgs", async () => {
      const events: NativeHookEvent[] = [];
      const agent = { addEventToLog: (event: NativeHookEvent) => events.push(event) } as unknown as AgentContext;
      const manager = new NativeHookManager(stackTrace, agent);
      const params = normalizeInputParams(
        [
          ["int", "val"],
          ["int *", "out", { direction: "out" }],
        ],
        DEFAULT_DECODER_SETTINGS,
      );
      const [hooks] = await resultsOf(await manager.resolveHooks([nativeHook(LIBC, "atoi", { params })]));
      const hook: NativeHook = { ...hooks![0], symbolName: "write_val", address: cm.write_val };

      manager.registerHooks([hook]);
      const writeVal = new NativeFunction(cm.write_val, "void", ["int", "pointer"]);
      const outBuf = Memory.alloc(4);
      outBuf.writeInt(0);

      await untilHooked(
        () => writeVal(21, outBuf),
        () => events.length > 0,
      );
      events.length = 0;
      try {
        writeVal(21, outBuf);
      } finally {
        manager.unregisterHooks([hook]);
      }

      expect(events).toHaveLength(1);
      expect(events[0].argsIn).toEqual([{ type: "int", name: "val", value: 21 }]);
      expect(events[0].argsOut).toEqual([{ type: "int *", name: "out", value: 42 }]);
    });

    it("adds the errno of a call that returns -1 with errno: true", async () => {
      const events: NativeHookEvent[] = [];
      const agent = { addEventToLog: (event: NativeHookEvent) => events.push(event) } as unknown as AgentContext;
      const manager = new NativeHookManager(stackTrace, agent);
      const params = normalizeInputParams([["int", "fail"]], DEFAULT_DECODER_SETTINGS);
      const returns = normalizeInputReturn(["int", { errno: true }], DEFAULT_DECODER_SETTINGS);
      const [hooks] = await resultsOf(await manager.resolveHooks([nativeHook(LIBC, "atoi", { params, returns })]));
      const hook: NativeHook = { ...hooks![0], symbolName: "unlink_missing", address: cmErrno.unlink_missing };

      manager.registerHooks([hook]);
      const unlinkMissing = new NativeFunction(cmErrno.unlink_missing, "int", ["int"]);
      await untilHooked(
        () => unlinkMissing(0),
        () => events.length > 0,
      );
      events.length = 0;
      try {
        unlinkMissing(0);
        unlinkMissing(1);
      } finally {
        manager.unregisterHooks([hook]);
      }

      expect(events.map((event) => event.returnValue)).toEqual([
        { type: "int", value: 0, errno: null },
        { type: "int", value: -1, errno: { number: 2, name: "ENOENT", message: "No such file or directory" } },
      ]);
    });

    it("adds the errno next to the value of any decoder", async () => {
      const events: NativeHookEvent[] = [];
      const agent = { addEventToLog: (event: NativeHookEvent) => events.push(event) } as unknown as AgentContext;
      const manager = new NativeHookManager(stackTrace, agent);
      const params = normalizeInputParams([["int", "fail"]], DEFAULT_DECODER_SETTINGS);
      const returns = normalizeInputReturn(["int", { decoder: "fd", errno: true }], DEFAULT_DECODER_SETTINGS);
      const [hooks] = await resultsOf(await manager.resolveHooks([nativeHook(LIBC, "atoi", { params, returns })]));
      const hook: NativeHook = { ...hooks![0], symbolName: "unlink_missing", address: cmErrno.unlink_missing };

      manager.registerHooks([hook]);
      const unlinkMissing = new NativeFunction(cmErrno.unlink_missing, "int", ["int"]);
      try {
        await untilHooked(
          () => unlinkMissing(1),
          () => events.length > 0,
        );
      } finally {
        manager.unregisterHooks([hook]);
      }

      expect(events[0].returnValue).toEqual({
        type: "int",
        value: { fd: -1, path: null },
        errno: { number: 2, name: "ENOENT", message: "No such file or directory" },
      });
    });

    it("decodes arguments of every size beyond the registers, also next to a callerFilter", async () => {
      const text = Memory.allocUtf8String("frooky");
      const values: [string, NativeFunctionArgumentType, NativeFunctionArgumentValue, unknown][] = [
        ...Array.from({ length: 8 }, (_, i): [string, "double", number, number] => ["double", "double", i + 0.5, i + 0.5]),
        ...Array.from({ length: 8 }, (_, i): [string, "int", number, number] => ["int", "int", -i - 1, -i - 1]),
        ["double", "double", 8.5, 8.5],
        ["float", "float", 9.25, 9.25],
        ["signed char", "int8", -3, -3],
        ["bool", "bool", 1, true],
        ["short", "int16", -300, -300],
        ["unsigned int", "uint32", 4000000000, 4000000000],
        ["const char *", "pointer", text, "frooky"],
        ["unsigned char", "uint8", 200, 200],
        ["long", "int64", int64("-9000000000"), "-9000000000"],
        ["float", "float", -1.5, -1.5],
        ["int", "int", 42, 42],
      ];
      const decodeWith = async (count: number, hookSettings: HookSettings) => {
        const called = values.slice(0, count);
        const events: NativeHookEvent[] = [];
        const agent = { addEventToLog: (event: NativeHookEvent) => events.push(event) } as unknown as AgentContext;
        const manager = new NativeHookManager(stackTrace, agent);
        const params = normalizeInputParams(
          called.map(([type]) => type),
          DEFAULT_DECODER_SETTINGS,
        );
        const [hooks] = await resultsOf(await manager.resolveHooks([nativeHook(LIBC, "atoi", { params, hookSettings })]));
        const hook: NativeHook = { ...hooks![0], symbolName: "take_many", address: cm.take_many };
        const takeMany = new NativeFunction(
          cm.take_many,
          "int",
          called.map(([, type]) => type),
        ) as unknown as (...args: NativeFunctionArgumentValue[]) => number;

        manager.registerHooks([hook]);
        try {
          await untilHooked(
            () => void takeMany(...called.map(([, , value]) => value)),
            () => events.length > 0,
          );
        } finally {
          manager.unregisterHooks([hook]);
        }
        return events[0].argsIn!.map(({ value }) => value);
      };

      expect(await decodeWith(values.length, DEFAULT_HOOK_SETTINGS)).toEqual(values.map(([, , , expected]) => expected));
      // Records every caller, but through the filter that runs in native code where it can.
      const filter = { ...DEFAULT_HOOK_SETTINGS, callerFilter: { not: { equals: "none" } } };
      expect(await decodeWith(20, filter)).toEqual(values.slice(0, 20).map(([, , , expected]) => expected));
    });

    it("reads text up to its terminator if the caller passes a negative length, and no other buffer", async () => {
      const ascii = Memory.allocUtf8String("text\0rest");
      const utf16 = Memory.allocUtf16String("text\0rest");
      const decodeWith = async (type: string, settings: InputParamSettings, text: NativePointer, n: number) => {
        const events: NativeHookEvent[] = [];
        const agent = { addEventToLog: (event: NativeHookEvent) => events.push(event) } as unknown as AgentContext;
        const manager = new NativeHookManager(stackTrace, agent);
        const params = normalizeInputParams(
          [
            [type, "text", { slice: { length: "n" }, ...settings }],
            ["int", "n"],
          ],
          DEFAULT_DECODER_SETTINGS,
        );
        const returns = normalizeInputReturn("int", DEFAULT_DECODER_SETTINGS);
        const [hooks] = await resultsOf(await manager.resolveHooks([nativeHook(LIBC, "atoi", { params, returns })]));
        const hook: NativeHook = { ...hooks![0], symbolName: "take_text", address: cm.take_text };
        const takeText = new NativeFunction(cm.take_text, "int", ["pointer", "int"]);
        manager.registerHooks([hook]);
        try {
          await untilHooked(
            () => void takeText(text, n),
            () => events.length > 0,
          );
        } finally {
          manager.unregisterHooks([hook]);
        }
        return [...(events[0].argsIn ?? []), ...(events[0].argsOut ?? [])].find(({ name }) => name === "text")!.value;
      };

      expect(await decodeWith("const char *", {}, ascii, -1)).toBe("text");
      expect(await decodeWith("const char *", {}, ascii, 2)).toBe("te");
      expect(await decodeWith("void *", { decoder: "string" }, ascii, -1)).toBe("text");
      expect(await decodeWith("void *", { decoder: "utf16" }, utf16, -1)).toBe("text");
      expect(await decodeWith("void *", { decoder: "utf16" }, utf16, 4)).toBe("te");
      expect(await decodeWith("void *", {}, ascii, -1)).toBeNull();
      expect(await decodeWith("char *", { direction: "out" }, ascii, -1)).toBeNull();
      expect(await decodeWith("char *", { direction: "out", slice: { length: "$ret" } }, ascii, -1)).toBeNull();
    });

    itOnIos("decodes CommonCrypto CC_SHA256 input and out digest buffer", async () => {
      const events: NativeHookEvent[] = [];
      const agent = { addEventToLog: (event: NativeHookEvent) => events.push(event) } as unknown as AgentContext;
      const manager = new NativeHookManager(stackTrace, agent);
      const params = normalizeInputParams(
        [
          ["const void *", "data", { slice: { length: "len" }, decoder: "string" }],
          ["uint32_t", "len"],
          ["unsigned char *", "md", { direction: "out", slice: { length: 32 }, decoder: "hex" }],
        ],
        DEFAULT_DECODER_SETTINGS,
      );
      const [hooks] = await resultsOf(await manager.resolveHooks([nativeHook("libcommonCrypto.dylib", "CC_SHA256", { params })]));
      expect(hooks).not.toBeNull();
      const sha256 = new NativeFunction(hooks![0].address, "pointer", ["pointer", "uint32", "pointer"]);
      const input = Memory.allocUtf8String("frooky");
      const digest = Memory.alloc(32);

      manager.registerHooks(hooks!);
      try {
        await untilHooked(
          () => sha256(input, 6, digest),
          () => events.some((e) => e.argsIn?.[0]?.value === "frooky"),
        );
      } finally {
        manager.unregisterHooks(hooks!);
      }

      const match = events.find((e) => e.argsIn?.[0]?.value === "frooky")!;
      expect(match.argsIn).toEqual([
        { type: "const void *", name: "data", value: "frooky" },
        { type: "uint32_t", name: "len", value: 6 },
      ]);
      expect(match.argsOut).toEqual([
        { type: "unsigned char *", name: "md", value: "0xe710c5b88dc209bb723ca261d2a1828cc1089fd23f9f81e92a079e0111219afc" },
      ]);
    });

    it("passes the decoded return value to an out param with slice.length: $ret", async () => {
      const events: NativeHookEvent[] = [];
      const agent = { addEventToLog: (event: NativeHookEvent) => events.push(event) } as unknown as AgentContext;
      const manager = new NativeHookManager(stackTrace, agent);
      const params = normalizeInputParams(
        [
          ["void *", "buf", { direction: "out", slice: { length: "$ret" }, decoder: "string" }],
          ["int", "len"],
          ["int", "fail"],
        ],
        DEFAULT_DECODER_SETTINGS,
      );
      const returns = normalizeInputReturn("int", DEFAULT_DECODER_SETTINGS);
      const [hooks] = await resultsOf(await manager.resolveHooks([nativeHook(LIBC, "atoi", { params, returns })]));
      const hook: NativeHook = { ...hooks![0], symbolName: "fill_hello", address: cm.fill_hello };

      manager.registerHooks([hook]);
      const fillHello = new NativeFunction(cm.fill_hello, "int", ["pointer", "int", "int"]);
      // the rest of the buffer isn't written: decoded with `len`, it would show up
      const buffer = Memory.allocUtf8String("xxxxxxxxxxxxxxx");

      await untilHooked(
        () => fillHello(buffer, 16, 0),
        () => events.length > 0,
      );
      events.length = 0;
      try {
        fillHello(buffer, 16, 0);
        fillHello(buffer, 16, 1);
      } finally {
        manager.unregisterHooks([hook]);
      }

      expect(events.map((event) => [event.argsOut, event.returnValue!.value])).toEqual([
        [[{ type: "void *", name: "buf", value: "hello" }], 5],
        // a negative length, e.g. -1 for an error, decodes as null
        [[{ type: "void *", name: "buf", value: null }], -1],
      ]);
    });

    it("takes slice.length: $ret from a return value with errno: true", async () => {
      const events: NativeHookEvent[] = [];
      const agent = { addEventToLog: (event: NativeHookEvent) => events.push(event) } as unknown as AgentContext;
      const manager = new NativeHookManager(stackTrace, agent);
      const params = normalizeInputParams([["void *", "buf", { direction: "out", slice: { length: "$ret" } }]], DEFAULT_DECODER_SETTINGS);
      const returns = normalizeInputReturn(["int", { errno: true }], DEFAULT_DECODER_SETTINGS);
      const [hooks] = await resultsOf(await manager.resolveHooks([nativeHook(LIBC, "atoi", { params, returns })]));
      const hook: NativeHook = { ...hooks![0], symbolName: "fill_hello", address: cm.fill_hello };
      const fillHello = new NativeFunction(cm.fill_hello, "int", ["pointer", "int", "int"]);
      const buffer = Memory.allocUtf8String("xxxxxxxxxxxxxxx");

      manager.registerHooks([hook]);
      try {
        await untilHooked(
          () => fillHello(buffer, 16, 0),
          () => events.length > 0,
        );
      } finally {
        manager.unregisterHooks([hook]);
      }

      expect(events[0].argsOut).toEqual([{ type: "void *", name: "buf", value: "hello" }]);
      expect(events[0].returnValue).toEqual({ type: "int", value: 5, errno: null });
    });

    it("records a call with a void return when the function is entered", async () => {
      const events: NativeHookEvent[] = [];
      const agent = { addEventToLog: (event: NativeHookEvent) => events.push(event) } as unknown as AgentContext;
      const manager = new NativeHookManager(stackTrace, agent);
      const returns = normalizeInputReturn("void", DEFAULT_DECODER_SETTINGS);
      const [hooks] = await resultsOf(await manager.resolveHooks([nativeHook(LIBC, "bsearch", { returns })]));
      const bsearch = new NativeFunction(hooks![0].address, "pointer", ["pointer", "pointer", "size_t", "size_t", "pointer"]);
      let eventsDuringCall = 0;
      const compare = new NativeCallback(() => ((eventsDuringCall = events.length), 0), "int", ["pointer", "pointer"]);
      const element = Memory.alloc(4);
      manager.registerHooks(hooks!);
      try {
        await untilHooked(
          () => bsearch(element, element, 1, 4, compare),
          () => eventsDuringCall > 0,
        );
      } finally {
        manager.unregisterHooks(hooks!);
      }

      expect(events[0].returnValue).toEqual({ type: "void", value: null });
    });

    describe("of a known function", () => {
      const knownLibraries: KnownLibrary[] = [{ modules: [LIBC], functions: { atoi: { params: [["const char *", "text"]], returns: "int" } } }];

      async function callAtoi(overrides: Partial<NativeSymbolHookDeclaration>): Promise<NativeHookEvent> {
        const events: NativeHookEvent[] = [];
        const agent = { addEventToLog: (event: NativeHookEvent) => events.push(event) } as unknown as AgentContext;
        const manager = new NativeHookManager(stackTrace, agent, { knownLibraries });
        const [hooks] = await resultsOf(await manager.resolveHooks([nativeHook(LIBC, "atoi", overrides)]));
        const atoi = new NativeFunction(hooks![0].address, "int", ["pointer"]);
        const text = Memory.allocUtf8String("42");
        manager.registerHooks(hooks!);
        try {
          await untilHooked(
            () => atoi(text),
            () => events.length > 0,
          );
        } finally {
          manager.unregisterHooks(hooks!);
        }
        return events[0];
      }

      it("decodes its arguments and return value without a declaration", async () => {
        const event = await callAtoi({});
        expect(event.argsIn).toEqual([{ type: "const char *", name: "text", value: "42" }]);
        expect(event.returnValue).toEqual({ type: "int", value: 42 });
      });

      it("decodes the return value of a hook that only declares params", async () => {
        const event = await callAtoi({ params: normalizeInputParams([["char *", "digits"]], DEFAULT_DECODER_SETTINGS) });
        expect(event.argsIn).toEqual([{ type: "char *", name: "digits", value: "42" }]);
        expect(event.returnValue).toEqual({ type: "int", value: 42 });

        const withoutArguments = await callAtoi({ params: [] });
        expect(withoutArguments.argsIn ?? []).toEqual([]);
        expect(withoutArguments.returnValue).toEqual({ type: "int", value: 42 });
      });

      it("decodes the arguments of a hook that only declares returns", async () => {
        const event = await callAtoi({ returns: normalizeInputReturn("bool", DEFAULT_DECODER_SETTINGS) });
        expect(event.argsIn).toEqual([{ type: "const char *", name: "text", value: "42" }]);
        expect(event.returnValue?.type).toBe("bool");
      });

      it("only uses the declaration of a hook that has params and returns", async () => {
        const event = await callAtoi({
          params: normalizeInputParams([["char *", "digits"]], DEFAULT_DECODER_SETTINGS),
          returns: normalizeInputReturn("bool", DEFAULT_DECODER_SETTINGS),
        });
        expect(event.argsIn).toEqual([{ type: "char *", name: "digits", value: "42" }]);
        expect(event.returnValue?.type).toBe("bool");
      });

      it("records only the calls with empty params and a void return", async () => {
        const event = await callAtoi({ params: [], returns: normalizeInputReturn("void", DEFAULT_DECODER_SETTINGS) });
        expect(event.argsIn ?? []).toEqual([]);
        expect(event.toJSON().returnValue).toBeUndefined();
      });
    });
  });
});
