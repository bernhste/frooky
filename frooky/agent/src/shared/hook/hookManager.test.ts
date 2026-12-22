import type { FrookyAgent } from "../../FrookyAgent";
import { Decoder } from "../decoders/baseDecoder";
import type { DecoderArgRole } from "../decoders/decoderArgs";
import { DECODER_ARG_ROLES } from "../decoders/decoderArgs";
import type { Decodable, Direction, Param, RetType } from "../decoders/decodable";
import type { DecodedValue } from "../decoders/decodedValue";
import type { DecoderResolver } from "../decoders/decoderResolver";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../defaultValues";
import type { HookEvent } from "../event/hookEvent";
import type { Slice } from "../frookySettings";
import { logger } from "../logger";
import type { PlatformStackTrace } from "../platformStackTrace";
import { FilterMismatchError } from "../utils";
import type { Hook } from "./hook";
import { filteredCallCount } from "./hook";
import type { ParamDecoder, Resolution } from "./hookManager";
import { HookManager } from "./hookManager";

function createFakeFrookyAgent(targetReady: Promise<void> = Promise.resolve()): FrookyAgent {
  return { addEventToLog: (_event: HookEvent) => {}, targetReady } as unknown as FrookyAgent;
}

type TestValue = string;

class FakeDecoder extends Decoder<TestValue> {
  readonly decoderName = "FakeDecoder";
  override readonly sliceRoles: readonly DecoderArgRole[] = DECODER_ARG_ROLES;

  constructor(
    decodable: Decodable,
    private readonly decodeFn: (value: TestValue, arg?: any) => DecodedValue = (value) => ({
      type: decodable.type,
      name: decodable.name,
      value,
    }),
  ) {
    super(decodable);
  }

  public decode(value: TestValue, arg?: any): DecodedValue {
    return this.decodeFn(value, arg);
  }
}

class FakeDecoderResolver implements DecoderResolver<TestValue> {
  public readonly resolveCalls: Decodable[] = [];

  constructor(private readonly makeDecoder: (decodable: Decodable) => Decoder<TestValue> = (decodable) => new FakeDecoder(decodable)) {}

  public resolveDecoder(decodable: Decodable): Decoder<TestValue> {
    this.resolveCalls.push(decodable);
    return this.makeDecoder(decodable);
  }
}

const fakeStackTrace: PlatformStackTrace = {
  build: () => ({ javaStackTrace: [], nativeStackTrace: [] }),
};

// exposes HookManager's protected members
class TestHookManager extends HookManager<unknown, Hook, TestValue> {
  public async resolveHooks(): Promise<Resolution<Hook[] | null>[]> {
    return [];
  }

  protected installHooks(): number {
    return 0;
  }

  protected targetOf(): Record<string, unknown> {
    return {};
  }

  public unregisterHooks(): void {}

  public describeInstalledHook(): string | undefined {
    return undefined;
  }

  public otherHooksOnSameFunction(): Hook[] {
    return [];
  }

  public exposedResolveParamDecoders(params: Param[], returns?: RetType): ParamDecoder<TestValue>[] {
    return this.resolveParamDecoders(params, returns);
  }

  public exposedResolveArgDecoders(params: Param[] | undefined): { in: ParamDecoder<TestValue>[]; out: ParamDecoder<TestValue>[] } {
    return this.resolveArgDecoders(params);
  }

  public exposedReportHookError(hook: Hook, e: unknown, message: string): void {
    this.reportHookError(hook, e, message);
  }

  public exposedResolveRetTypeDecoder(returns: RetType): Decoder<TestValue> {
    return this.resolveRetTypeDecoder(returns);
  }

  public exposedDecodeArgs(args: TestValue[], paramDecoders: ParamDecoder<TestValue>[], target?: string, returnValue?: DecodedValue): DecodedValue[] {
    return this.decodeArgs(args, paramDecoders, target, returnValue);
  }
}

function createManager(
  resolver: DecoderResolver<TestValue> = new FakeDecoderResolver(),
  stackTrace: PlatformStackTrace = fakeStackTrace,
  frookyAgent: FrookyAgent = createFakeFrookyAgent(),
): TestHookManager {
  return new TestHookManager(resolver, stackTrace, frookyAgent);
}

function makeParam(overrides: Partial<Param> = {}): Param {
  return {
    type: "int",
    name: "arg0",
    direction: "in",
    settings: { ...DEFAULT_DECODER_SETTINGS },
    ...overrides,
  };
}

describe("HookManager", () => {
  describe("reportHookError()", () => {
    let errorSpy: Mock;

    beforeEach(() => {
      errorSpy = spyOn(logger, "error");
    });

    afterEach(() => {
      errorSpy.mockRestore();
    });

    it("counts a FilterMismatchError as a filtered call without logging it", () => {
      const hook: Hook = { hookSettings: DEFAULT_HOOK_SETTINGS, decoderSettings: DEFAULT_BASE_DECODER_SETTINGS };

      createManager().exposedReportHookError(hook, new FilterMismatchError(), "Error during 'onEnter' of foo");

      expect(filteredCallCount(hook)).toBe(1);
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it("logs any other error with the message", () => {
      const hook: Hook = { hookSettings: DEFAULT_HOOK_SETTINGS, decoderSettings: DEFAULT_BASE_DECODER_SETTINGS };

      createManager().exposedReportHookError(hook, new Error("boom"), "Error during 'onEnter' of foo");

      expect(filteredCallCount(hook)).toBe(0);
      expect(errorSpy).toHaveBeenCalledWith("Error during 'onEnter' of foo: Error: boom");
    });
  });

  describe("resolveArgDecoders()", () => {
    it("splits the decoders into in and out, with inout params in both", () => {
      const manager = createManager();
      const params: Param[] = [
        makeParam({ name: "a", direction: "in" }),
        makeParam({ name: "b", direction: "out" }),
        makeParam({ name: "c", direction: "inout" }),
      ];

      const { in: inDecoders, out: outDecoders } = manager.exposedResolveArgDecoders(params);

      expect(inDecoders.map(({ name, argIndex }) => [name, argIndex])).toEqual([
        ["a", 0],
        ["c", 2],
      ]);
      expect(outDecoders.map(({ name, argIndex }) => [name, argIndex])).toEqual([
        ["b", 1],
        ["c", 2],
      ]);
    });

    it("checks the argFilter of an inout param on entry only", () => {
      const settings = { ...DEFAULT_DECODER_SETTINGS, argFilter: { equals: 1 } };
      const { in: inDecoders, out: outDecoders } = createManager().exposedResolveArgDecoders([
        makeParam({ name: "a", direction: "inout", settings }),
        makeParam({ name: "b", direction: "out", settings }),
      ]);

      expect(inDecoders.map(({ matchesArgFilter }) => matchesArgFilter !== undefined)).toEqual([true]);
      expect(outDecoders.map(({ matchesArgFilter }) => matchesArgFilter !== undefined)).toEqual([false, true]);
    });

    it("returns no decoders without params", () => {
      expect(createManager().exposedResolveArgDecoders(undefined)).toEqual({ in: [], out: [] });
    });
  });

  describe("resolveParamDecoders()", () => {
    let warnSpy: Mock;

    beforeEach(() => {
      warnSpy = spyOn(logger, "warn");
    });

    afterEach(() => {
      warnSpy.mockRestore();
    });

    it("resolves a decoder for each param and carries argIndex/direction/name/argFilter through", () => {
      const manager = createManager();
      const params: Param[] = [
        makeParam({ name: "a", type: "int", direction: "in" }),
        makeParam({ name: "b", type: "string", direction: "out", settings: { ...DEFAULT_DECODER_SETTINGS, argFilter: { matches: "^x" } } }),
      ];

      const result = manager.exposedResolveParamDecoders(params);

      expect(result).toHaveLength(2);
      expect(result[0].argIndex).toBe(0);
      expect(result[0].direction).toBe("in");
      expect(result[0].name).toBe("a");
      expect(result[0].matchesArgFilter).toBeUndefined();
      expect(result[1].argIndex).toBe(1);
      expect(result[1].direction).toBe("out");
      expect(result[1].name).toBe("b");
      expect(["x1", "1x"].map((value) => result[1].matchesArgFilter!(value))).toEqual([true, false]);
    });

    it("does not forward the 'direction' field to the decoder resolver", () => {
      const resolver = new FakeDecoderResolver();
      const manager = createManager(resolver);
      const params: Param[] = [makeParam({ name: "a", type: "int", direction: "out" })];

      manager.exposedResolveParamDecoders(params);

      expect(resolver.resolveCalls).toEqual([{ type: "int", name: "a", settings: DEFAULT_DECODER_SETTINGS }]);
    });

    it("resolves the decoder of a param a role names, with that param's own type and settings", () => {
      const resolver = new FakeDecoderResolver();
      const manager = createManager(resolver);
      // the buffer's custom decoder must not be applied to the length it references
      const bufferSettings = { ...DEFAULT_DECODER_SETTINGS, decoder: "string" as const, slice: { length: "length" } };
      const lengthSettings = { ...DEFAULT_DECODER_SETTINGS, maxItems: 5 };
      const params: Param[] = [
        makeParam({ name: "length", type: "int", settings: lengthSettings }),
        makeParam({ name: "buffer", type: "pointer", settings: bufferSettings }),
      ];

      const result = manager.exposedResolveParamDecoders(params);

      expect(result).toHaveLength(2);
      const source = result[1].decoderArgs!.length!;
      expect(source.kind).toBe("param");
      expect(source.kind === "param" && source.index).toBe(0);
      expect(resolver.resolveCalls[2]).toEqual({ type: "int", settings: lengthSettings });
    });

    it("resolves a number and the return value as sources of roles", () => {
      const manager = createManager();
      const settings = { ...DEFAULT_DECODER_SETTINGS, slice: { offset: 4, length: "$ret" } };
      const params: Param[] = [makeParam({ name: "buffer", type: "pointer", direction: "out", settings })];

      const [buffer] = manager.exposedResolveParamDecoders(params, { type: "int", settings: DEFAULT_DECODER_SETTINGS });

      expect(buffer.decoderArgs).toEqual({ offset: { kind: "number", value: 4 }, length: { kind: "returnValue" } });
    });

    it("rejects a role that names no param", () => {
      const settings = { ...DEFAULT_DECODER_SETTINGS, slice: { length: "size" } };
      const params: Param[] = [makeParam({ name: "buffer", type: "pointer", settings }), makeParam({ name: "count", type: "size_t" })];

      expect(() => createManager().exposedResolveParamDecoders(params)).toThrow(
        "'slice.length: size' of param 'buffer' names no parameter of the hook",
      );
    });

    it("rejects $ret on a param decoded before the return and in a hook without a return value", () => {
      const settings = { ...DEFAULT_DECODER_SETTINGS, slice: { length: "$ret" } };
      const returns = { type: "int", settings: DEFAULT_DECODER_SETTINGS };
      const resolve = (direction: Direction, returns?: RetType) => () =>
        createManager().exposedResolveParamDecoders([makeParam({ name: "buffer", type: "pointer", direction, settings })], returns);

      for (const direction of ["in", "inout"] as const) {
        expect(resolve(direction, returns)).toThrow("'slice.length: $ret' of param 'buffer' needs 'direction: out'");
      }
      expect(resolve("out")).toThrow("'slice.length: $ret' of param 'buffer' needs a return value");
      expect(resolve("out", { ...returns, type: "void" })).toThrow("needs a return value");
      expect(resolve("out", returns)).not.toThrow();
    });

    it("rejects a slice the decoder of the param can't select", () => {
      class SlicedDecoder extends FakeDecoder {
        constructor(
          decodable: Decodable,
          override readonly sliceRoles: readonly DecoderArgRole[],
        ) {
          super(decodable);
        }
      }
      const resolve = (sliceRoles: readonly DecoderArgRole[], slice: Slice) => () =>
        createManager(new FakeDecoderResolver((decodable) => new SlicedDecoder(decodable, sliceRoles))).exposedResolveParamDecoders([
          makeParam({ name: "value", settings: { ...DEFAULT_DECODER_SETTINGS, decoder: "sockaddr", slice } }),
        ]);

      expect(resolve([], { length: 1 })).toThrow(
        "'slice' doesn't work on int 'value' with 'decoder: sockaddr', only on arrays, buffers and pointers",
      );
      expect(resolve(["length"], { length: 1, offset: 1 })).toThrow(
        "'slice.offset' doesn't work on int 'value' with 'decoder: sockaddr', only 'slice.length'",
      );
      expect(resolve(["length"], { length: 1 })).not.toThrow();
    });

    it("returns an empty array for an empty params list", () => {
      const manager = createManager();
      expect(manager.exposedResolveParamDecoders([])).toEqual([]);
    });

    it("resolves a role when the param using it and other params are unnamed", () => {
      const manager = createManager();
      const bufferSettings = { ...DEFAULT_DECODER_SETTINGS, slice: { length: "count" } };
      // e.g. write(int, const void *, size_t count): only the referenced param needs a name
      const params: Param[] = [
        makeParam({ name: undefined, type: "int" }),
        makeParam({ name: undefined, type: "const void *", settings: bufferSettings }),
        makeParam({ name: "count", type: "size_t" }),
      ];

      const result = manager.exposedResolveParamDecoders(params);

      expect(result).toHaveLength(3);
      const source = result[1].decoderArgs!.length!;
      expect(source.kind === "param" && source.index).toBe(2);
      expect(warnSpy).not.toHaveBeenCalled();
    });
  });

  describe("resolveRetTypeDecoder()", () => {
    it("delegates to the decoder resolver for the given returns", () => {
      const resolver = new FakeDecoderResolver();
      const manager = createManager(resolver);
      const returns: RetType = { type: "int", settings: DEFAULT_DECODER_SETTINGS };

      const decoder = manager.exposedResolveRetTypeDecoder(returns);

      expect(resolver.resolveCalls).toEqual([returns]);
      expect(decoder).toBeDefined();
    });
  });

  describe("decodeArgs()", () => {
    it("decodes each arg with its paramDecoder and returns the decoded values in order", () => {
      const manager = createManager();
      const decoderA = new FakeDecoder({ type: "int", settings: DEFAULT_DECODER_SETTINGS }, (value) => ({ type: "int", value: `decoded-${value}` }));
      const decoderB = new FakeDecoder({ type: "string", settings: DEFAULT_DECODER_SETTINGS }, (value) => ({
        type: "string",
        value: `decoded-${value}`,
      }));
      const paramDecoders: ParamDecoder<TestValue>[] = [
        { decoder: decoderA, argIndex: 0, direction: "in", name: "a" },
        { decoder: decoderB, argIndex: 1, direction: "in", name: "b" },
      ];

      const result = manager.exposedDecodeArgs(["x", "y"], paramDecoders);

      expect(result).toEqual([
        { type: "int", value: "decoded-x" },
        { type: "string", value: "decoded-y" },
      ]);
    });

    it("returns an empty array when there are no paramDecoders", () => {
      const manager = createManager();
      expect(manager.exposedDecodeArgs([], [])).toEqual([]);
    });

    it("throws FilterMismatchError and stops processing once a decoded value fails its argFilter", () => {
      const manager = createManager();
      const decoderA = new FakeDecoder({ type: "string", settings: DEFAULT_DECODER_SETTINGS }, (value) => ({ type: "string", value }));
      let decoderBCalled = false;
      const decoderB = new FakeDecoder({ type: "string", settings: DEFAULT_DECODER_SETTINGS }, (value) => {
        decoderBCalled = true;
        return { type: "string", value };
      });
      const paramDecoders: ParamDecoder<TestValue>[] = [
        { decoder: decoderA, argIndex: 0, direction: "in", name: "a", matchesArgFilter: (value) => value === "nope" },
        { decoder: decoderB, argIndex: 1, direction: "in", name: "b" },
      ];

      expect(() => manager.exposedDecodeArgs(["mismatch", "y"], paramDecoders)).toThrow(new FilterMismatchError());
      expect(decoderBCalled).toBeFalsy();
    });

    it("decodes the args with an argFilter first, and returns all in the order of the params", () => {
      const manager = createManager();
      const decoded: string[] = [];
      const decoder = new FakeDecoder({ type: "string", settings: DEFAULT_DECODER_SETTINGS }, (value) => {
        decoded.push(value);
        return { type: "string", value };
      });
      const paramDecoders: ParamDecoder<TestValue>[] = [
        { decoder, argIndex: 0, direction: "in", name: "a" },
        { decoder, argIndex: 1, direction: "in", name: "b", matchesArgFilter: (value) => value === "y" },
      ];

      expect(() => manager.exposedDecodeArgs(["x", "other"], paramDecoders)).toThrow(new FilterMismatchError());
      expect(decoded).toEqual(["other"]);

      decoded.length = 0;
      expect(manager.exposedDecodeArgs(["x", "y"], paramDecoders).map(({ value }) => value)).toEqual(["x", "y"]);
      expect(decoded).toEqual(["y", "x"]);
    });

    it("passes the value of each role to the decoder: a decoded param, a number and the return value", () => {
      const manager = createManager();
      const lengthDecoder = new FakeDecoder({ type: "int", settings: DEFAULT_DECODER_SETTINGS }, (value) => ({
        type: "int",
        value: Number(value),
      }));
      let receivedArgs: unknown;
      const bufferDecoder = new FakeDecoder({ type: "pointer", settings: DEFAULT_DECODER_SETTINGS }, (value, args) => {
        receivedArgs = args;
        return { type: "pointer", value };
      });
      const paramDecoders: ParamDecoder<TestValue>[] = [
        { decoder: lengthDecoder, argIndex: 0, direction: "in", name: "length" },
        {
          decoder: bufferDecoder,
          argIndex: 1,
          direction: "in",
          name: "buffer",
          decoderArgs: { length: { kind: "param", name: "length", index: 0, decoder: lengthDecoder }, offset: { kind: "number", value: 2 } },
        },
      ];

      manager.exposedDecodeArgs(["4", "buf-ptr"], paramDecoders);
      expect(receivedArgs).toEqual({ length: 4, offset: 2 });

      paramDecoders[1].decoderArgs = { length: { kind: "returnValue" } };
      manager.exposedDecodeArgs(["4", "buf-ptr"], paramDecoders, "hook", { type: "int", value: 3 });
      expect(receivedArgs).toEqual({ length: 3 });
    });
  });
});
