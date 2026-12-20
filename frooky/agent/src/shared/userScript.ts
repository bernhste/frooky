export type UserScriptBridge = { module: string; global: string; value: unknown };

export type UserScriptLogLevel = "info" | "debug" | "warning" | "error";

export type UserScriptMessage =
  { frooky: "userLog"; script: string; level: UserScriptLogLevel; text: string } | { frooky: "userSend"; script: string; payload: unknown };

type Post = (message: UserScriptMessage, data?: ArrayBuffer | number[] | null) => void;

function formatLogArgs(args: unknown[]): string {
  return args.map((arg) => (arg instanceof ArrayBuffer ? hexdump(arg) : String(arg))).join(" ");
}

type BridgeFunction = (...args: unknown[]) => unknown;

// Calls a function of the bridge with the bridge as `this`, also after `const { perform } = Java`. Unlike with bind(),
// classes keep their statics and prototype, e.g. `Java.ClassFactory.get()` and `ObjC.Object`.
function callOnBridge(fn: BridgeFunction, bridge: object, module: () => object): BridgeFunction {
  return new Proxy(fn, {
    apply: (target, self: unknown, args) => Reflect.apply(target, self === undefined || self === module() ? bridge : self, args),
  });
}

// Exposes the bridge also as `default` and by its global name, so each import style works.
function wrapBridgeModule(bridgeValue: unknown, globalName: string): unknown {
  if (!bridgeValue || (typeof bridgeValue !== "object" && typeof bridgeValue !== "function")) {
    return bridgeValue;
  }
  const bridge = bridgeValue as object;
  const functions = new Map<BridgeFunction, BridgeFunction>();
  const isSelf = (prop: string | symbol) => prop === "default" || prop === globalName;
  const valueOf = (prop: string | symbol): unknown => {
    if (isSelf(prop)) return module;
    const value: unknown = Reflect.get(bridge, prop, bridge);
    if (typeof value !== "function") return value;
    let wrapped = functions.get(value as BridgeFunction);
    if (!wrapped) {
      wrapped = callOnBridge(value as BridgeFunction, bridge, () => module);
      functions.set(value as BridgeFunction, wrapped);
    }
    return wrapped;
  };
  // A Proxy must return the very value of a read-only property of its target, as ObjC's are: an empty target has none.
  const module: object = new Proxy(
    {},
    {
      get: (_, prop) => valueOf(prop),
      set: (_, prop, value) => Reflect.set(bridge, prop, value, bridge),
      has: (_, prop) => isSelf(prop) || Reflect.has(bridge, prop),
      getPrototypeOf: () => Reflect.getPrototypeOf(bridge),
      getOwnPropertyDescriptor: (_, prop) =>
        isSelf(prop) || prop in bridge ? { value: valueOf(prop), writable: true, enumerable: true, configurable: true } : undefined,
      ownKeys() {
        const props = new Set<string | symbol>();
        for (let current: object | null = bridge; current && current !== Object.prototype; current = Object.getPrototypeOf(current)) {
          for (const name of Object.getOwnPropertyNames(current)) {
            if (name !== "constructor") props.add(name);
          }
        }
        props.add("default");
        props.add(globalName);
        return [...props];
      },
    },
  );
  return module;
}

// Evaluates a host-compiled -l script IIFE with the agent's bridges and isolated console/send/rpc.
export function runUserScript(name: string, source: string, bridges: UserScriptBridge[], post: Post = send): void {
  const log =
    (level: UserScriptLogLevel) =>
    (...args: unknown[]) =>
      post({ frooky: "userLog", script: name, level, text: formatLogArgs(args) });
  const bridgeMap = new Map<string, unknown>(bridges.map((b) => [b.module, wrapBridgeModule(b.value, b.global)]));
  const scope: Record<string, unknown> = {
    console: { log: log("info"), info: log("info"), debug: log("debug"), warn: log("warning"), error: log("error") },
    send: (payload: unknown, data?: ArrayBuffer | number[] | null) => post({ frooky: "userSend", script: name, payload }, data),
    rpc: { exports: {} },
    require: (id: string) => {
      const mod = bridgeMap.get(id);
      if (mod === undefined) throw new Error(`Cannot find module "${id}"`);
      return mod;
    },
  };
  for (const bridge of bridges) scope[bridge.global] = bridgeMap.get(bridge.module);
  const names = Object.keys(scope);
  // Keep source on line 1 so stack trace line numbers match the original file.
  const run: (...args: unknown[]) => void = Script.evaluate(name, `(function (${names.join(", ")}) {${source}\n})`);
  run.apply(
    globalThis,
    names.map((n) => scope[n]),
  );
}
