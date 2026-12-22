import Java from "frida-java-bridge";
import type { AgentContext } from "../../shared/hook/agentContext";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../../shared/defaultValues";
import type { DecoderSettings } from "../../shared/frookySettings";
import type { JavaHookDeclaration } from "../../shared/hook/hookDeclaration";
import type { Resolution } from "../../shared/hook/hookManager";
import { isWaiting } from "../../shared/hook/hookManager";
import { normalizeInputParams } from "../../shared/inputParsing/inputDecodableTypes";
import type { InputParam } from "../../shared/inputParsing/inputDecodableTypes";
import { logger } from "../../shared/logger";
import type { PlatformStackTrace } from "../../shared/platformStackTrace";
import { registerTestClass } from "../decoders/utils/registerTestClass";
import type { JavaHook } from "./javaHook";
import type { JavaHookEvent } from "./javaHookEvent";
import { createTestHookManager } from "./testHookManager";

const stackTrace: PlatformStackTrace = { build: () => ({ javaStackTrace: [], nativeStackTrace: [] }) };

// A class of this test only, so that hooking its methods can't disturb the app. Registered on first use, because
// registerTestClass() needs the app's cache directory, which isn't there while the test file loads.
let echoClassCache: Java.Wrapper | undefined;

function echo(): Java.Wrapper {
  return (echoClassCache ??= registerTestClass({
    name: `com.frooky.test.SetEcho${Date.now()}`,
    methods: {
      echoInt: { returnType: "int", argumentTypes: ["int"], implementation: (value: number) => value },
      echoString: {
        returnType: "java.lang.String",
        argumentTypes: ["java.lang.String"],
        implementation: (value: unknown) => value,
      },
      echoBytes: { returnType: "[B", argumentTypes: ["[B"], implementation: (value: unknown) => value },
    },
  }));
}

let echoInstanceCache: Java.Wrapper | undefined;

function instance(): Java.Wrapper {
  return (echoInstanceCache ??= echo().$new());
}

async function resultOf<T>(resolution: Resolution<T>): Promise<T> {
  const result = await resolution;
  if (isWaiting(result)) throw new Error("expected the hook to resolve at once");
  return result;
}

function setup() {
  const events: JavaHookEvent[] = [];
  const agent = { addEventToLog: (event: JavaHookEvent) => events.push(event) } as unknown as AgentContext;
  const manager = createTestHookManager(stackTrace, agent);

  async function hook(method: string, params?: InputParam[], returns?: DecoderSettings): Promise<JavaHook[]> {
    const declaration: JavaHookDeclaration = {
      javaClass: String(echo().$className),
      method,
      hookSettings: DEFAULT_HOOK_SETTINGS,
      decoderSettings: DEFAULT_BASE_DECODER_SETTINGS,
      ...(params && { params: normalizeInputParams(params) }),
      ...(returns && { returns }),
    };
    const [resolution] = await manager.resolveHooks([declaration]);
    const hooks = (await resultOf(resolution)) as JavaHook[];
    manager.registerHooks(hooks);
    return hooks;
  }

  return { manager, events, hook };
}

describe("JavaHookManager with 'set'", () => {
  it("passes the set value to the method and records both values", async () => {
    const { manager, events, hook } = setup();
    const hooks = await hook("echoInt", [["int", "value", { set: 5 }]]);
    try {
      // The method returns what it received, so 5 proves that the app got the set value.
      expect(instance().echoInt(1)).toBe(5);
      expect(events).toHaveLength(1);
      expect(events[0].argsIn).toEqual([{ type: "int", name: "value", originalValue: 1, value: 5 }]);
    } finally {
      manager.unregisterHooks(hooks);
      await manager.prepareDetach();
    }
  });

  it("replaces the return value the caller gets, while the method still runs", async () => {
    const { manager, events, hook } = setup();
    const calls: number[] = [];
    const hooks = await hook("echoInt", [["int", "value"]], { ...DEFAULT_DECODER_SETTINGS, set: 7 });
    try {
      calls.push(instance().echoInt(1));
      expect(calls).toEqual([7]);
      expect(events).toHaveLength(1);
      expect(events[0].returnValue).toEqual({ type: "int", originalValue: 1, value: 7 });
      // The argument is unchanged, so the method itself ran with what the caller passed.
      expect(events[0].argsIn).toEqual([{ type: "int", name: "value", value: 1 }]);
    } finally {
      manager.unregisterHooks(hooks);
      await manager.prepareDetach();
    }
  });

  it("sets a string", async () => {
    const { manager, events, hook } = setup();
    const hooks = await hook("echoString", [["java.lang.String", "text", { set: "patched" }]]);
    try {
      expect(String(instance().echoString(Java.use("java.lang.String").$new("original")))).toBe("patched");
      expect(events[0].argsIn).toEqual([{ type: "java.lang.String", name: "text", originalValue: "original", value: "patched" }]);
    } finally {
      manager.unregisterHooks(hooks);
      await manager.prepareDetach();
    }
  });

  it("sets bytes from hex", async () => {
    const { manager, hook } = setup();
    const hooks = await hook("echoBytes", [["[B", "data", { set: { hex: "0x0f23" } }]]);
    try {
      const original = Java.array("byte", [1, 2]);
      expect(Array.from(instance().echoBytes(original) as unknown as number[])).toEqual([15, 35]);
    } finally {
      manager.unregisterHooks(hooks);
      await manager.prepareDetach();
    }
  });

  it("only sets the value of a call that the argFilter records", async () => {
    const { manager, events, hook } = setup();
    const hooks = await hook("echoInt", [["int", "value", { argFilter: { equals: 7 }, set: 5 }]]);
    try {
      expect(instance().echoInt(1)).toBe(1);
      expect(events).toHaveLength(0);
      expect(instance().echoInt(7)).toBe(5);
      expect(events).toHaveLength(1);
    } finally {
      manager.unregisterHooks(hooks);
      await manager.prepareDetach();
    }
  });

  it("records the call and warns once when the type can't take the value", async () => {
    const { manager, events, hook } = setup();
    const warnSpy = spyOn(logger, "warn");
    const hooks = await hook("echoInt", [["int", "value", { set: "text" }]]);
    try {
      expect(instance().echoInt(1)).toBe(1);
      expect(instance().echoInt(2)).toBe(2);
      expect(events).toHaveLength(2);
      expect(events[0].argsIn).toEqual([{ type: "int", name: "value", value: 1 }]);
      const warnings = warnSpy.mock.calls.map(([message]) => String(message)).filter((message) => message.includes("'set'"));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("needs a number");
    } finally {
      warnSpy.mockRestore();
      manager.unregisterHooks(hooks);
      await manager.prepareDetach();
    }
  });

  it("warns that 'set' on an out parameter changes nothing", async () => {
    const { manager, hook } = setup();
    const warnSpy = spyOn(logger, "warn");
    try {
      const hooks = await hook("echoInt", [["int", "value", { direction: "out", set: 5 }]]);
      const warnings = warnSpy.mock.calls.map(([message]) => String(message));
      expect(warnings.some((message) => message.includes("has no effect with 'direction: out'"))).toBe(true);
      manager.unregisterHooks(hooks);
    } finally {
      warnSpy.mockRestore();
      await manager.prepareDetach();
    }
  });
});
