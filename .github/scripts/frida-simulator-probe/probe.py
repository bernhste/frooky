"""Attaches Frida to an app in the booted iOS Simulator and reports, for the symbols Frida's agent looks up in libSystem,
which module defines them and through which chain of LC_REEXPORT_DYLIB they are reached from libSystem.B.dylib.
Frida's Darwin export lookup follows only one level of re-exports (frida/frida#3800), so a symbol two or more levels
deep resolves to NULL with Frida >= 17.15.0, where the lookup stopped using dlsym.

    python probe.py --app value_passing.frooky.target.app --out probe.json
    python probe.py --pid 4858
    python probe.py --pid 4858 --exit-monitor   # with Frida's exit monitor, which then has to see the app exit

Exits with 1 when the attach or the script fails, e.g. when the app crashes as the agent loads.
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
import threading

import frida

# The lookups of Frida's agent: Stalker's thread exit (gum_find_thread_exit_implementation), the exit monitor, and
# the thread helpers of gumprocess-darwin.c. `exit` is a control, one level deep.
SYMBOLS = ["pthread_exit", "_exit", "pthread_from_mach_thread_np", "pthread_setname_np", "exit"]

AGENT = r"""
const SYMBOLS = __SYMBOLS__;
const LC_ID_DYLIB = 0xd;
const LC_REEXPORT_DYLIB = 0x8000001f;
const MH_MAGIC_64 = 0xfeedfacf;
const MH_PREBOUND = 0x10;
const RTLD_DEFAULT = ptr(-2);

const modules = Process.enumerateModules();

// install name, flags and LC_REEXPORT_DYLIB names of a loaded Mach-O image
function machO(module) {
  const header = module.base;
  if (header.readU32() !== MH_MAGIC_64) {
    return { error: "not a 64-bit Mach-O" };
  }
  const ncmds = header.add(16).readU32();
  const flags = header.add(24).readU32();
  let installName = null;
  const reexports = [];
  let command = header.add(32);
  for (let i = 0; i !== ncmds; i++) {
    const cmd = command.readU32();
    const size = command.add(4).readU32();
    if (cmd === LC_ID_DYLIB || cmd === LC_REEXPORT_DYLIB) {
      const name = command.add(command.add(8).readU32()).readUtf8String();
      if (cmd === LC_ID_DYLIB) {
        installName = name;
      } else {
        reexports.push(name);
      }
    }
    command = command.add(size);
  }
  return { installName, flags, prebound: (flags & MH_PREBOUND) !== 0, reexports };
}

// the loaded module of an install name, e.g. `/usr/lib/system/libsystem_pthread.dylib`, and how it matched
function findLoaded(installName) {
  const exact = modules.find((m) => m.path === installName);
  if (exact !== undefined) {
    return { module: exact, match: "path" };
  }
  const suffix = modules.find((m) => m.path.endsWith(installName));
  if (suffix !== undefined) {
    return { module: suffix, match: "path suffix (sysroot)" };
  }
  const basename = installName.split("/").pop();
  const byName = modules.find((m) => m.name === basename);
  if (byName !== undefined) {
    return { module: byName, match: "basename" };
  }
  return { module: null, match: "not loaded" };
}

const libSystem = Process.getModuleByName("libSystem.B.dylib");

// breadth-first through LC_REEXPORT_DYLIB from libSystem.B: each module with its depth and the chain to it
const graph = {};
const chains = new Map([[libSystem.path, [libSystem.name]]]);
const queue = [libSystem];
while (queue.length !== 0) {
  const module = queue.shift();
  const info = machO(module);
  const chain = chains.get(module.path);
  graph[module.path] = { name: module.name, depth: chain.length - 1, ...info, resolved: [] };
  for (const name of info.reexports || []) {
    const { module: target, match } = findLoaded(name);
    graph[module.path].resolved.push({ installName: name, path: target === null ? null : target.path, match });
    if (target !== null && !chains.has(target.path)) {
      chains.set(target.path, [...chain, target.name]);
      queue.push(target);
    }
  }
}

const dlsym = new NativeFunction(Module.getGlobalExportByName("dlsym"), "pointer", ["pointer", "pointer"]);
const libSystemExports = new Set(libSystem.enumerateExports().map((e) => e.name));

const symbols = {};
for (const symbol of SYMBOLS) {
  const address = dlsym(RTLD_DEFAULT, Memory.allocUtf8String(symbol));
  const definer = address.isNull() ? null : Process.findModuleByAddress(address);
  let gum = null;
  try {
    const found = libSystem.findExportByName(symbol);
    gum = found === null ? null : found.toString();
  } catch (e) {
    gum = "error: " + e.message;
  }
  symbols[symbol] = {
    dlsym: address.toString(),
    definedIn: definer === null ? null : definer.path,
    reexportChain: definer === null ? null : chains.get(definer.path) || "not reachable from libSystem.B",
    libSystemFindExportByName: gum,
    inLibSystemEnumerateExports: libSystemExports.has(symbol),
  };
}

send({
  frida: Frida.version,
  arch: Process.arch,
  platform: Process.platform,
  libSystem: libSystem.path,
  symbols,
  reexportGraph: graph,
  libsystemModules: modules.filter((m) => /libSystem|libsystem_|libdyld|dyld_sim/.test(m.name))
    .map((m) => ({ name: m.name, path: m.path, base: m.base.toString() })),
});
"""


def launch(app: str) -> int:
    # as the runner's user: root would launch it in root's own, empty simulator set; prints e.g. `<app>: 12345`
    out = subprocess.run(
        ["xcrun", "simctl", "launch", "--terminate-running-process", "booted", app],
        check=True,
        capture_output=True,
        text=True,
    ).stdout
    return int(out.rsplit(":", 1)[1])


# Makes the app send a message on its main thread and exit right after: Frida's exit monitor hooks `_exit` to deliver
# the agent's pending messages before the process goes away. The main thread, as the exit monitor waits for the JS
# thread; NativeFunction releases the JS lock while exit() runs.
EXIT_AGENT = r"""
const exit = new NativeFunction(Module.getGlobalExportByName("exit"), "void", ["int"]);
const dispatchAsync = new NativeFunction(Module.getGlobalExportByName("dispatch_async_f"), "void",
    ["pointer", "pointer", "pointer"]);
const onMainThread = new NativeCallback(() => {
  send("exiting");
  exit(0);
}, "void", ["pointer"]);
dispatchAsync(Module.getGlobalExportByName("_dispatch_main_q"), NULL, onMainThread);
"""


def attach(pid: int, exit_monitor: bool) -> frida.Session:
    device = frida.get_local_device()
    if exit_monitor:
        return device.attach(pid)
    try:
        # the exit monitor hooks `_exit`, which Frida >= 17.15.0 resolves to NULL here (frida/frida#3800)
        return device.attach(pid, exit_monitor=False)
    except TypeError:
        return device.attach(pid)


def check_exit_monitor(session: frida.Session, detached: list[str], timeout: float) -> dict:
    """Whether the message the app sends right before exit() arrives, and why the session ended."""
    arrived = threading.Event()
    ended = threading.Event()
    session.on("detached", lambda reason, crash: ended.set())
    script = session.create_script(EXIT_AGENT)
    script.on("message", lambda message, data: message.get("payload") == "exiting" and arrived.set())
    script.load()
    ended.wait(timeout)
    return {
        "messageBeforeExit": arrived.is_set(),
        "detachReason": detached[0] if detached else None,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    target = parser.add_mutually_exclusive_group(required=True)
    target.add_argument("--app", help="bundle id to launch in the booted simulator")
    target.add_argument("--pid", type=int, help="PID of a running simulator app")
    parser.add_argument("--out", help="file to write the report to (JSON)")
    parser.add_argument("--timeout", type=float, default=30)
    parser.add_argument(
        "--exit-monitor",
        action="store_true",
        help="attach with Frida's exit monitor, then make the app exit and check the monitor delivers its last message",
    )
    args = parser.parse_args()

    pid = args.pid if args.pid is not None else launch(args.app)
    monitor = "with" if args.exit_monitor else "without"
    print(f"Frida {frida.__version__}: attaching to PID {pid} {monitor} the exit monitor", flush=True)

    done = threading.Event()
    result: dict = {}
    detached: list[str] = []

    session = attach(pid, args.exit_monitor)
    session.on("detached", lambda reason, crash: (detached.append(f"{reason} {crash or ''}".strip()), done.set()))
    script = session.create_script(AGENT.replace("__SYMBOLS__", json.dumps(SYMBOLS)))
    script.on("message", lambda message, data: (result.update(message), done.set()))
    script.load()
    if not done.wait(args.timeout):
        print(f"No report within {args.timeout} s", file=sys.stderr)
        return 1
    if detached:
        print(f"Detached: {detached[0]}", file=sys.stderr)
        return 1
    if result.get("type") != "send":
        print(f"Script failed: {json.dumps(result, indent=2)}", file=sys.stderr)
        return 1

    report = result["payload"]
    status = 0
    if args.exit_monitor:
        report["exitMonitor"] = check_exit_monitor(session, detached, args.timeout)
        if report["exitMonitor"] != {"messageBeforeExit": True, "detachReason": "process-terminated"}:
            status = 1
    text = json.dumps(report, indent=2)
    print(text)
    if args.out:
        with open(args.out, "w") as f:
            f.write(text + "\n")
    if not detached:
        session.detach()
    return status


if __name__ == "__main__":
    sys.exit(main())
