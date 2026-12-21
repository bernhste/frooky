#!/usr/bin/env python3
"""Measure how long an app takes to start with frooky, how long until its hooks are ready, and the memory it needs (docs/develop.md)."""

from __future__ import annotations

import argparse
import re
import signal
import statistics
import subprocess
import sys
import tempfile
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

import frida
from _appium import appium_restart_app
from _benchmark import ANDROID_APP, device_table, measure_devices
from _device import DEFAULT_IOS_BUNDLE_ID, Device
from _device_selection import add_common_args, add_selection_args, apply_adb_host, ready_appium_url, select_devices

HOOK_FILES: dict[str, dict[str, str]] = {
    "android": {
        "1 Java method": "  - { javaClass: javax.crypto.Cipher, hooks: [getInstance] }\n",
        "`javax.crypto.*`, `EVP_*`": "  - { javaClass: 'javax.crypto.*', hooks: ['*'] }\n  - { module: libcrypto.so, hooks: ['EVP_*'] }\n",
    },
    "ios": {
        "1 Objective-C method": "  - { objcClass: NSURL, hooks: ['-absoluteString'] }\n",
        "`-*` of `NSURL`, `CC*`": "  - { objcClass: NSURL, hooks: ['-*'] }\n  - { module: libcommonCrypto.dylib, hooks: ['CC*'] }\n",
        "1 Swift method (preview)": "  - { swiftStruct: Foundation.URL, hooks: ['init(string:)'] }\n",
    },
}
WITHOUT_FROOKY = "Without frooky"
FRIDA_ONLY = "Spawned by Frida, no script"
TABLES = {
    "firstScreenMs": ("Spawn: until the first screen", "ms"),
    "spawnReadyMs": ("Spawn: until the hooks are ready", "ms"),
    "attachReadyMs": ("Attach: until the hooks are ready", "ms"),
    "memoryMb": ("Memory of the app", "MB"),
    "hooks": ("Hooked methods and functions", "count"),
}
FRIDA_SPAWN = """\
import frida, sys
device = frida.get_device(sys.argv[1], timeout=10)
pid = device.spawn(sys.argv[2])
session = device.attach(pid)
device.resume(pid)
print("resumed", flush=True)
sys.stdin.read()
"""
# phys_footprint in the task_vm_info of the app, which Xcode shows as its memory.
FOOTPRINT = """\
const task = Module.getGlobalExportByName("mach_task_self_").readU32();
const taskInfo = new NativeFunction(Module.getGlobalExportByName("task_info"), "int", ["uint", "int", "pointer", "pointer"]);
rpc.exports = {
  bytes() {
    const info = Memory.alloc(1024);
    const error = taskInfo(task, 22, info, Memory.alloc(4).writeU32(256));
    if (error !== 0) throw new Error(`task_info failed with ${error}`);
    return info.add(144).readU64().toNumber();
  },
};
"""
START_TIMEOUT = 60
STOP_TIMEOUT = 30
# Time for the app to finish what it does after its first screen.
SETTLE_SECONDS = 2
DISPLAYED = re.compile(r"Displayed (\S+)/\S+.*?: \+(?:(\d+)s)?(\d+)ms")
READY = re.compile(r"Hooks ready: ([\d,]+) hooked")


def displayed_ms(log: str, app: str) -> int | None:
    """How long Android took from the request to start the app until its first screen was drawn, including the time it was suspended."""
    times = [int(seconds or 0) * 1000 + int(ms) for package, seconds, ms in DISPLAYED.findall(log) if package == app]
    return times[-1] if times else None


class Phone:
    def __init__(self, device: Device, app: str):
        self.device = device
        self.app = app

    def adb(self, *command: str) -> str:
        return subprocess.run(["adb", "-s", self.device.serial, *command], env=self.device.env(), capture_output=True, text=True, check=True, timeout=START_TIMEOUT).stdout

    def stop_app(self) -> None:
        self.adb("shell", "am", "force-stop", self.app)
        self.adb("logcat", "-c")
        time.sleep(1)

    def start_app(self) -> None:
        self.adb("shell", "monkey", "-p", self.app, "-c", "android.intent.category.LAUNCHER", "1")

    def first_screen_ms(self) -> int:
        deadline = time.monotonic() + START_TIMEOUT
        while time.monotonic() < deadline:
            if (ms := displayed_ms(self.adb("logcat", "-d", "-s", "ActivityTaskManager:I"), self.app)) is not None:
                return ms
            time.sleep(0.3)
        raise RuntimeError(f"the app showed no screen within {START_TIMEOUT} s")

    def memory_mb(self) -> float:
        time.sleep(SETTLE_SECONDS)
        match = re.search(r"TOTAL PSS:\s+(\d+)", self.adb("shell", "dumpsys", "meminfo", self.app))
        if not match:
            raise RuntimeError("the app ended")
        return int(match[1]) / 1024


@contextmanager
def frooky_running(device: Device, target: list[str], hook_file: Path) -> Iterator[dict[str, float]]:
    """Runs frooky until its hooks are ready, and stops it like Ctrl+C at the end."""
    address = ["-H", device.frida_host] if device.frida_host else ["-D", device.serial]
    command = [str(Path(sys.executable).with_name("frooky")), *address, *target, "-o", str(hook_file.with_name("output.ndjson")), str(hook_file)]
    start = time.monotonic()
    process = subprocess.Popen(command, env=device.env(), stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    timer = threading.Timer(START_TIMEOUT, process.kill)
    timer.start()
    assert process.stdout
    lines: list[str] = []
    try:
        for line in process.stdout:
            lines.append(line.strip())
            if match := READY.search(line):
                ready = {"ms": (time.monotonic() - start) * 1000, "hooks": int(match[1].replace(",", ""))}
                break
        else:
            raise RuntimeError("frooky ended: " + " / ".join(filter(None, lines[-6:])))
        timer.cancel()
        threading.Thread(target=process.stdout.read, daemon=True).start()
        yield ready
        process.send_signal(signal.SIGINT)
        if (code := process.wait(STOP_TIMEOUT)) != 0:
            raise RuntimeError(f"frooky stopped with exit code {code}")
    finally:
        timer.cancel()
        if process.poll() is None:
            process.kill()
            process.wait()


def without_frooky(phone: Phone) -> dict[str, float]:
    phone.stop_app()
    phone.start_app()
    return {"firstScreenMs": phone.first_screen_ms(), "memoryMb": phone.memory_mb()}


def spawned_by_frida(phone: Phone) -> dict[str, float]:
    phone.stop_app()
    process = subprocess.Popen([sys.executable, "-c", FRIDA_SPAWN, phone.device.serial, phone.app], env=phone.device.env(), stdin=subprocess.PIPE, stdout=subprocess.DEVNULL)
    try:
        return {"firstScreenMs": phone.first_screen_ms(), "memoryMb": phone.memory_mb()}
    finally:
        process.communicate(timeout=STOP_TIMEOUT)


def spawned_by_frooky(phone: Phone, hook_file: Path) -> dict[str, float]:
    phone.stop_app()
    with frooky_running(phone.device, ["-f", phone.app], hook_file) as ready:
        return {"firstScreenMs": phone.first_screen_ms(), "memoryMb": phone.memory_mb(), "spawnReadyMs": ready["ms"], "hooks": ready["hooks"]}


def attached(device: Device, target: list[str], hook_file: Path) -> dict[str, float]:
    with frooky_running(device, target, hook_file) as ready:
        return {"attachReadyMs": ready["ms"], "hooks": ready["hooks"]}


def ios_memory_mb(device: Device, target: str, restart: Callable[[], None], hook_file: Path | None) -> dict[str, float]:
    """The memory of an app with Frida Gadget, which includes Gadget also without frooky."""
    restart()
    time.sleep(SETTLE_SECONDS)
    session = frida.get_device_manager().add_remote_device(device.frida_host or "").attach(target)
    try:
        script = session.create_script(FOOTPRINT)
        script.load()
        if hook_file is None:
            return {"memoryMb": script.exports_sync.bytes() / 1024**2}
        with frooky_running(device, ["-n", target], hook_file):
            time.sleep(SETTLE_SECONDS)
            return {"memoryMb": script.exports_sync.bytes() / 1024**2}
    finally:
        session.detach()


def repeat(name: str, starts: int, run: Callable[[], dict[str, float]], title: str) -> dict[str, Any]:
    try:
        # The first run fills the caches of the system.
        rounds = [run() for _ in range(starts + 1)][1:]
    except (RuntimeError, subprocess.SubprocessError, frida.TransportError, frida.InvalidOperationError) as err:
        print(f"{title}: {name}: {err}", file=sys.stderr, flush=True)
        return {"name": name, "error": str(err)}
    result = {"name": name, **{key: [values[key] for values in rounds] for key in rounds[0]}}
    print(f"{title}: {name}: " + ", ".join(f"{key} {statistics.median(values):.0f} ({min(values):.0f} to {max(values):.0f})" for key, values in result.items() if key != "name"), file=sys.stderr, flush=True)
    return result


def measure_device(device: Device, args: argparse.Namespace) -> dict[str, Any]:
    title = device.title()
    app = device.bundle_id or (DEFAULT_IOS_BUNDLE_ID if device.platform == "ios" else ANDROID_APP)
    results: list[dict[str, Any]] = []
    with tempfile.TemporaryDirectory() as directory:
        hook_files = {}
        for index, (name, collections) in enumerate(HOOK_FILES[device.platform].items()):
            hook_files[name] = Path(directory) / f"hooks-{index}.yaml"
            hook_files[name].write_text(f"hookCollections:\n{collections}", encoding="utf-8")

        def measure(name: str, run: Callable[[], dict[str, float]]) -> dict[str, Any]:
            return repeat(name, args.starts, run, title)

        if device.frida_mode == "gadget":
            # Frida can't spawn an app with Gadget.
            appium_url = ready_appium_url(args, device)
            target = device.frida_target or "Gadget"

            def restart() -> None:
                appium_restart_app(appium_url, device, app)

            def measure_memory(name: str, path: Path | None) -> dict[str, Any]:
                return repeat(name, args.starts, lambda: ios_memory_mb(device, target, restart, path), title)

            restart()
            attached_results = [measure(name, lambda path=path: attached(device, ["-n", target], path)) for name, path in hook_files.items()]
            results.append(measure_memory(WITHOUT_FROOKY, None))
            results += [{**result, **measure_memory(name, path)} for result, (name, path) in zip(attached_results, hook_files.items(), strict=True)]
            return {"device": title, "results": results}

        phone = Phone(device, app)
        results.append(measure(WITHOUT_FROOKY, lambda: without_frooky(phone)))
        results.append(measure(FRIDA_ONLY, lambda: spawned_by_frida(phone)))
        spawned = [measure(name, lambda path=path: spawned_by_frooky(phone, path)) for name, path in hook_files.items()]
        phone.stop_app()
        phone.start_app()
        phone.first_screen_ms()
        time.sleep(SETTLE_SECONDS)
        results += [{**result, **measure(name, lambda path=path: attached(device, ["-N", app], path))} for result, (name, path) in zip(spawned, hook_files.items(), strict=True)]
        phone.stop_app()
    return {"device": title, "results": results}


def markdown_table(reports: list[dict[str, Any]], key: str) -> str:
    title, unit = TABLES[key]
    shown = [{**report, "results": [result for result in report["results"] if key in result]} for report in reports]
    shown = [report for report in shown if report["results"]]
    return device_table(shown, title, unit, lambda result: f"{statistics.median(result[key]):.0f}")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    add_common_args(parser)
    add_selection_args(parser, allow_all=True)
    parser.add_argument("-n", "--starts", type=int, default=10, help="Measured starts per case, of which the median is shown (default: 10)")
    parser.add_argument("-o", "--output", type=Path, help="Write every measurement to this JSON file")
    return parser


def main() -> int:
    args = build_parser().parse_args()
    apply_adb_host(args.adb_host)
    reports = measure_devices(select_devices(args, default_all=False), lambda device: measure_device(device, args), args.output)
    print("\n\n".join(markdown_table(reports, key) for key in TABLES))
    return 1 if any("error" in result for report in reports for result in report["results"]) else 0


if __name__ == "__main__":
    raise SystemExit(main())
