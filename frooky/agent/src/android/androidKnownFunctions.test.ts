import type { AgentContext } from "../shared/hook/agentContext";
import { NativeDecoderResolver } from "../native/decoders/nativeDecoderResolver";
import type { NativeHookEvent } from "../native/hook/nativeHookEvent";
import { NativeHookManager } from "../native/hook/nativeHookManager";
import { knownDeclaration } from "../native/knownFunctions";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../shared/defaultValues";
import { isWaiting } from "../shared/hook/hookManager";
import { untilHooked, writeSockaddrFamily } from "../shared/testSupport";
import { KNOWN_FUNCTIONS } from "./androidKnownFunctions";

const libc = Process.getModuleByName("libc.so");
const libcFunction = <R extends NativeFunctionReturnType, A extends NativeFunctionArgumentType[] | []>(name: string, ret: R, args: A) =>
  new NativeFunction(libc.getExportByName(name), ret, args);

// The events of the calls of `symbol` with `isOurs` arguments, hooked without `params` and `returns`.
async function eventOf(symbol: string, call: () => void, isOurs: (event: NativeHookEvent) => boolean, module = "libc.so"): Promise<NativeHookEvent> {
  const events: NativeHookEvent[] = [];
  const agent = { addEventToLog: (event: NativeHookEvent) => isOurs(event) && events.push(event) } as unknown as AgentContext;
  const manager = new NativeHookManager({ build: () => ({ javaStackTrace: [], nativeStackTrace: [] }) }, agent, {
    knownLibraries: KNOWN_FUNCTIONS,
  });
  const declaration = { module, symbol, hookSettings: DEFAULT_HOOK_SETTINGS, decoderSettings: DEFAULT_BASE_DECODER_SETTINGS };
  const [resolution] = await manager.resolveHooks([declaration]);
  const hooks = await resolution;
  if (isWaiting(hooks) || !hooks) throw new Error(`${symbol} isn't resolved`);
  manager.registerHooks(hooks);
  try {
    await untilHooked(call, () => events.length > 0);
  } finally {
    manager.unregisterHooks(hooks);
  }
  return events[0];
}

describe("KNOWN_FUNCTIONS of Android", () => {
  it("names functions that the system's libraries export", () => {
    const missing = KNOWN_FUNCTIONS.flatMap(({ modules, functions }) =>
      (modules ?? []).flatMap((name) => {
        const module = Process.getModuleByName(name);
        return Object.keys(functions).filter((symbol) => module.findExportByName(symbol) === null);
      }),
    );
    expect(missing).toEqual([]);
  });

  it("declares values that all have a decoder", () => {
    for (const { modules, functions } of KNOWN_FUNCTIONS) {
      for (const symbol of Object.keys(functions)) {
        const { params, returns } = knownDeclaration(KNOWN_FUNCTIONS, modules?.[0] ?? "libapp.so", symbol, DEFAULT_BASE_DECODER_SETTINGS)!;
        for (const decodable of returns ? [...params!, returns] : params!) {
          expect(() => NativeDecoderResolver.resolveDecoder(decodable)).not.toThrow();
        }
      }
    }
  });

  it("decodes open()", async () => {
    const open = libcFunction("open", "int", ["pointer", "int"]);
    const missing = "/frooky/missing";
    const event = await eventOf(
      "open",
      () => open(Memory.allocUtf8String(missing), 0x80000),
      ({ argsIn }) => argsIn?.[0].value === missing,
    );
    expect(event.argsIn?.[1]).toEqual({ type: "int", name: "flags", value: ["O_RDONLY", "O_CLOEXEC"] });
    expect(event.returnValue).toMatchObject({ value: { fd: -1, path: null }, errno: { name: "ENOENT" } });
  });

  it("decodes what read() wrote to the buffer", async () => {
    const fds = Memory.alloc(8);
    libcFunction("pipe", "int", ["pointer"])(fds);
    const [readEnd, writeEnd] = [fds.readS32(), fds.add(4).readS32()];
    const write = libcFunction("write", "int", ["int", "pointer", "size_t"]);
    const read = libcFunction("read", "int", ["int", "pointer", "size_t"]);
    const buffer = Memory.alloc(64);
    const event = await eventOf(
      "read",
      () => {
        write(writeEnd, Memory.allocUtf8String("frooky"), 6);
        read(readEnd, buffer, 64);
      },
      ({ argsIn }) => (argsIn![0].value as { fd: number }).fd === readEnd,
    );
    const close = libcFunction("close", "int", ["int"]);
    close(readEnd);
    close(writeEnd);
    expect(event.argsOut).toEqual([{ type: "void *", name: "buf", value: "frooky" }]);
    expect(event.returnValue).toEqual({ type: "ssize_t", value: "6", errno: null });
  });

  it("decodes the address and the errno of connect()", async () => {
    const connect = libcFunction("connect", "int", ["int", "pointer", "uint"]);
    const address = Memory.alloc(16);
    writeSockaddrFamily(address, 2, 16);
    address.add(2).writeByteArray([0x01, 0xbb, 127, 0, 0, 1]);
    const event = await eventOf(
      "connect",
      () => connect(-1, address, 16),
      ({ argsIn }) => argsIn?.[1].value === "127.0.0.1:443",
    );
    expect(event.returnValue).toMatchObject({ value: -1, errno: { name: "EBADF" } });
  });

  it("decodes the file open() opened, without an errno", async () => {
    const open = libcFunction("open", "int", ["pointer", "int"]);
    const path = `/proc/${Process.id}/maps`;
    const event = await eventOf(
      "open",
      () => void libcFunction("close", "int", ["int"])(open(Memory.allocUtf8String(path), 0)),
      ({ argsIn }) => argsIn?.[0].value === path,
    );
    expect(event.returnValue).toMatchObject({ value: { path }, errno: null });
  });

  it("decodes exactly the bytes of UTF-16 text that SQLite gets, or up to the terminator for a length of -1", async () => {
    const sqlite = Module.load("libsqlite.so");
    const open = new NativeFunction(sqlite.getExportByName("sqlite3_open"), "int", ["pointer", "pointer"]);
    const prepare = new NativeFunction(sqlite.getExportByName("sqlite3_prepare16_v2"), "int", ["pointer", "pointer", "int", "pointer", "pointer"]);
    const finalize = new NativeFunction(sqlite.getExportByName("sqlite3_finalize"), "int", ["pointer"]);
    const close = new NativeFunction(sqlite.getExportByName("sqlite3_close"), "int", ["pointer"]);
    const [database, statement] = [Memory.alloc(8), Memory.alloc(8)];
    open(Memory.allocUtf8String(":memory:"), database);
    const sql = Memory.allocUtf16String("SELECT 4242 -- rest");
    const decodeSql = async (byteLength: number) => {
      const event = await eventOf(
        "sqlite3_prepare16_v2",
        () => {
          prepare(database.readPointer(), sql, byteLength, statement, NULL);
          finalize(statement.readPointer());
        },
        ({ argsIn }) => String(argsIn?.[1].value).startsWith("SELECT 4242"),
        sqlite.name,
      );
      expect(event.returnValue?.value).toBe("SQLITE_OK");
      return event.argsIn![1].value;
    };
    const decoded = [await decodeSql(22), await decodeSql(-1)];
    close(database.readPointer());
    expect(decoded).toEqual(["SELECT 4242", "SELECT 4242 -- rest"]);
  });

  it("decodes the address getsockname() wrote", async () => {
    const fd = libcFunction("socket", "int", ["int", "int", "int"])(2, 2, 0);
    const getsockname = libcFunction("getsockname", "int", ["int", "pointer", "pointer"]);
    const address = Memory.alloc(128);
    const length = Memory.alloc(4);
    const event = await eventOf(
      "getsockname",
      () => {
        length.writeU32(128);
        getsockname(fd, address, length);
      },
      ({ argsIn }) => (argsIn![0].value as { fd: number }).fd === fd,
    );
    libcFunction("close", "int", ["int"])(fd);
    expect(event.argsOut?.map(({ name, value }) => [name, value])).toEqual([
      ["addr", "0.0.0.0:0"],
      ["addrlen", 16],
    ]);
  });
});
