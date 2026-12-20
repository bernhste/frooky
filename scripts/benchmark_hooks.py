#!/usr/bin/env python3
"""Measure what a hooked call costs, per hook kind and setting, on Android and iOS devices (docs/develop.md)."""

from __future__ import annotations

import argparse
import json
import statistics
import subprocess
import sys
import threading
import time
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import frida
from _devices import DEFAULT_IOS_BUNDLE_ID, Device, appium_restart_app
from devices import AGENT_DIR, _add_common_args, _add_selection_args, _apply_adb_host, _ready_appium_url, _select_devices

ANDROID_APP = "value_passing_native.frooky.target.app"
APP_START_SECONDS = 3
CASE_TIMEOUT = 90
APP_GONE = (frida.InvalidOperationError, frida.ProcessNotFoundError, frida.TransportError)


def compile_benchmark(platform: str) -> Path:
    bundle = AGENT_DIR / "dist" / f"benchmark-{platform}.js"
    cli = AGENT_DIR / "node_modules" / "frida-compile" / "dist" / "cli.js"
    subprocess.run(["node", str(cli), f"benchmarks/{platform}.ts", "-o", str(bundle), "-c", "-S"], cwd=AGENT_DIR, check=True)
    return bundle


class App:
    """The target app with the benchmark script, started again after a case that ended it."""

    def __init__(self, job: dict[str, Any]):
        self.job = job
        self.pid: int | None = None
        self.start()

    def start(self) -> None:
        job = self.job
        if job["frida_host"]:
            if job["appium_url"]:
                appium_restart_app(job["appium_url"], Device(**job["device"]), job["app"])
            device = frida.get_device_manager().add_remote_device(job["frida_host"])
            self.session = device.attach(job["frida_target"])
        else:
            device = frida.get_device(job["serial"], timeout=10)
            self.pid = device.spawn(job["app"])
            self.session = device.attach(self.pid)
            device.resume(self.pid)
            time.sleep(APP_START_SECONDS)
        self.frida_device = device
        self.exports = self.load_script().exports_sync

    def load_script(self) -> frida.core.Script:
        script = self.session.create_script(Path(self.job["bundle"]).read_text(encoding="utf-8"), runtime=self.job["runtime"])
        script.on("message", lambda message, _: print(message.get("stack", message["description"]), file=sys.stderr) if message["type"] == "error" else None)
        script.load()
        if self.job["without_cmodule"]:
            script.exports_sync.disable_c_module()
        return script

    def stop(self) -> None:
        try:
            if self.pid is None:
                self.session.detach()
            else:
                self.frida_device.kill(self.pid)
        except APP_GONE:
            pass

    def run(self, index: int, options: dict[str, Any]) -> dict[str, Any]:
        timer = threading.Timer(CASE_TIMEOUT, self.session.detach)
        timer.start()
        try:
            return self.exports.run(index, options)
        finally:
            timer.cancel()


def run_worker(job: dict[str, Any]) -> dict[str, Any]:
    app = App(job)
    environment = app.exports.environment()
    names = app.exports.case_names()
    results = []
    for index, name in enumerate(names):
        if job["pattern"] and job["pattern"].lower() not in name.lower():
            continue
        try:
            results.append(app.run(index, {"rounds": job["rounds"], "roundMs": job["round_ms"]}))
        except frida.core.RPCException as err:
            results.append({"name": name, "error": str(err).splitlines()[0]})
        except APP_GONE as err:
            results.append({"name": name, "error": f"the app ended: {err}"})
            app.stop()
            app.start()
        print(f"{job['title']}: {describe(results[-1])}", file=sys.stderr, flush=True)
    app.stop()
    return {"device": job["title"], "environment": environment, "results": results}


NANOSECONDS = {"µs": 1e3, "ms": 1e6}


def format_ns(ns: float) -> str:
    if ns < 1000:
        return f"{ns:.0f} ns"
    return f"{ns / 1000:.3g} µs" if ns < 1e6 else f"{ns / 1e6:.3g} ms"


def problem_of(result: dict[str, Any]) -> str | None:
    """Why the times of a case can't be trusted: its calls weren't all recorded or all dropped."""
    if error := result.get("error"):
        return error
    if "recorded" not in result:
        return None
    calls = result["count"]
    recorded, dropped = (calls, 0) if result["calls"] == "recorded" else (0, calls)
    if (result["recorded"], result["dropped"]) == (recorded, dropped):
        return None
    return f"{result['recorded']} recorded and {result['dropped']} dropped of {calls} calls"


def describe(result: dict[str, Any]) -> str:
    if "wallNs" not in result:
        return f"{result['name']}: {result['error']}"
    spread = f"{format_ns(min(result['wallNs']))} to {format_ns(max(result['wallNs']))}"
    problem = problem_of(result)
    return f"{result['name']}: {format_ns(statistics.median(result['wallNs']))} ({spread})" + (f", UNRELIABLE: {problem}" if problem else "")


def markdown_table(reports: list[dict[str, Any]], title: str, times: str, unit: str) -> str:
    names = list(dict.fromkeys(result["name"] for report in reports for result in report["results"]))
    by_name = [{result["name"]: result for result in report["results"]} for report in reports]

    def cell(result: dict[str, Any] | None) -> str:
        if result is None or times not in result:
            return "-"
        time = statistics.median(result[times]) / NANOSECONDS[unit]
        return (f"{time:.3g}" if time < 1000 else f"{time:,.0f}") + (" (!)" if problem_of(result) else "")

    lines = [f"| {title} | " + " | ".join(f"{report['device']} ({unit})" for report in reports) + " |", "| --- |" + " ---: |" * len(reports)]
    lines += [f"| {name} | " + " | ".join(cell(results.get(name)) for results in by_name) + " |" for name in names]
    return "\n".join(lines)


def job_of(device: Device, args: argparse.Namespace, bundle: Path) -> dict[str, Any]:
    gadget = device.frida_mode == "gadget"
    return {
        "title": device.title(),
        "device": vars(device),
        "app": device.bundle_id or (DEFAULT_IOS_BUNDLE_ID if device.platform == "ios" else ANDROID_APP),
        "serial": device.serial,
        "frida_host": device.frida_host if gadget else None,
        "frida_target": device.frida_target or "Gadget",
        "appium_url": _ready_appium_url(args, device) if gadget else "",
        "bundle": str(bundle),
        "runtime": args.runtime,
        "without_cmodule": args.without_cmodule,
        "pattern": args.pattern,
        "rounds": args.rounds,
        "round_ms": args.round_ms,
    }


def run_job(device: Device, job: dict[str, Any]) -> dict[str, Any] | None:
    command = [sys.executable, __file__, "--worker", json.dumps(job)]
    process = subprocess.run(command, env=device.env(), stdout=subprocess.PIPE, text=True)
    return json.loads(process.stdout) if process.returncode == 0 else None


def machine_of(device: Device) -> str:
    address = device.adb_server or device.frida_host
    return address.rsplit(":", 1)[0] if address else "local"


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    _add_common_args(parser)
    _add_selection_args(parser, allow_all=True)
    parser.add_argument("-k", dest="pattern", help="Only run the cases whose name contains this text, e.g. callerFilter")
    parser.add_argument("--runtime", choices=("qjs", "v8"), default="qjs", help="JavaScript runtime (default: qjs, as frooky's)")
    parser.add_argument("--without-cmodule", action="store_true", help="Hook as on an iPhone without a jailbreak: no caller filter in C, swizzled Objective-C methods")
    parser.add_argument("--rounds", type=int, default=5, help="Measurements per case, of which the median is shown (default: 5)")
    parser.add_argument("--round-ms", type=int, default=60, help="Milliseconds per measurement (default: 60)")
    parser.add_argument("-o", "--output", type=Path, help="Write every measurement to this JSON file")
    return parser


def main() -> int:
    if sys.argv[1:2] == ["--worker"]:
        print(json.dumps(run_worker(json.loads(sys.argv[2]))))
        return 0
    args = build_parser().parse_args()
    _apply_adb_host(args.adb_host)
    devices = _select_devices(args, default_all=False)
    bundles = {platform: compile_benchmark(platform) for platform in sorted({device.platform for device in devices})}

    # Devices on the same machine would slow each other down.
    by_machine: dict[str, list[Device]] = defaultdict(list)
    for device in devices:
        by_machine[machine_of(device)].append(device)
    with ThreadPoolExecutor(max_workers=max(1, len(by_machine))) as pool:
        groups = list(pool.map(lambda group: [run_job(device, job_of(device, args, bundles[device.platform])) for device in group], by_machine.values()))
    reports = [report for group in groups for report in group if report]

    if args.output:
        args.output.write_text(json.dumps(reports, indent=2) + "\n", encoding="utf-8")
    print(markdown_table(reports, "Time per call", "wallNs", "µs"))
    print()
    print(markdown_table(reports, "First call on a thread", "firstCallNs", "µs"))
    return 0 if len(reports) == len(devices) else 1


if __name__ == "__main__":
    raise SystemExit(main())
