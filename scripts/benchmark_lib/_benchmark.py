"""What the benchmark scripts share: the target app with the benchmark script, and one worker process per device."""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
import threading
import time
from collections import defaultdict
from collections.abc import Callable, Iterable, Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path
from typing import Any

import frida
from device_lib._appium import appium_restart_app
from device_lib._device import AGENT_DIR, DEFAULT_IOS_BUNDLE_ID, ROOT, Device
from device_lib._device_selection import add_common_args, add_selection_args, apply_adb_host, ready_appium_url, select_devices

from benchmark_lib._performance_rows import DOCUMENTED

ANDROID_APP = "value_passing_native.frooky.target.app"
APP_START_SECONDS = 3
APP_GONE = (frida.InvalidOperationError, frida.ProcessNotFoundError, frida.TransportError)


class AppHangs(Exception):
    pass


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
        self.script = self.load_script()
        self.exports = self.script.exports_sync

    def load_script(self) -> frida.Script:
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

    def restart(self) -> None:
        self.stop()
        self.start()

    @contextmanager
    def detached_after(self, seconds: float) -> Iterator[None]:
        timer = threading.Timer(seconds, self.session.detach)
        timer.start()
        try:
            yield
        finally:
            timer.cancel()


Case = tuple[str, Callable[[], dict[str, Any]]]


def run_cases(app: App, cases: Iterable[Case], describe: Callable[[dict[str, Any]], str] | None, restart: Callable[[], None] | None = None) -> list[dict[str, Any]]:
    """The result of each case the user asked for, in order. A case that ended the app gets an error, and the others go on in a new app."""
    pattern = (app.job["pattern"] or "").lower()
    results = []
    for name, run in cases:
        if pattern not in name.lower() or (app.job["documented"] and name not in DOCUMENTED):
            continue
        try:
            results.append({**run(), "name": name})
        except frida.core.RPCException as err:
            results.append({"name": name, "error": str(err).splitlines()[0]})
        except APP_GONE as err:
            results.append({"name": name, "error": f"the app ended: {err}"})
            (restart or app.restart)()
        except AppHangs as err:
            results.append({"name": name, "error": str(err)})
            (restart or app.restart)()
        if describe:
            print(f"{app.job['title']}: {describe(results[-1])}", file=sys.stderr, flush=True)
    return results


def job_of(device: Device, args: argparse.Namespace, bundle: Path) -> dict[str, Any]:
    gadget = device.frida_mode == "gadget"
    return {
        "title": device.title(),
        "device": vars(device),
        "app": device.bundle_id or (DEFAULT_IOS_BUNDLE_ID if device.platform == "ios" else ANDROID_APP),
        "serial": device.serial,
        "frida_host": device.frida_host if gadget else None,
        "frida_target": device.frida_target or "Gadget",
        "appium_url": ready_appium_url(args, device) if gadget else "",
        "bundle": str(bundle),
        "runtime": args.runtime,
        "without_cmodule": args.without_cmodule,
        "pattern": args.pattern,
        "documented": getattr(args, "documented", False),
    }


def _run_in_worker(command: str, device: Device, job: dict[str, Any]) -> dict[str, Any] | None:
    # One process per device, because frida uses one adb server per process.
    process = subprocess.run([sys.executable, str(ROOT / "scripts" / "benchmark.py"), command, "--worker", json.dumps(job)], env=device.env(), stdout=subprocess.PIPE, text=True)
    return json.loads(process.stdout) if process.returncode == 0 else None


def run_as_worker(run_worker: Callable[[dict[str, Any]], dict[str, Any]]) -> bool:
    if sys.argv[1:2] != ["--worker"]:
        return False
    print(json.dumps(run_worker(json.loads(sys.argv[2]))))
    return True


def machine_of(device: Device) -> str:
    address = device.adb_server or device.frida_host
    return address.rsplit(":", 1)[0] if address else "local"


def by_machine(devices: Iterable[Device]) -> list[list[Device]]:
    """Devices on the same machine would slow each other down, so only the groups run in parallel."""
    groups: dict[str, list[Device]] = defaultdict(list)
    for device in devices:
        groups[machine_of(device)].append(device)
    return list(groups.values())


def write_reports(output: Path | None, reports: list[dict[str, Any]]) -> None:
    if output:
        # `benchmark.py tables` reads the file while the benchmark goes on.
        unfinished = output.with_suffix(".tmp")
        unfinished.write_text(json.dumps(reports, indent=2) + "\n", encoding="utf-8")
        unfinished.replace(output)


def measure_devices(devices: list[Device], run: Callable[[Device], dict[str, Any] | None], output: Path | None, first_reports: Iterable[dict[str, Any]] = ()) -> list[dict[str, Any]]:
    """The reports of the devices, in their order. The output file gets each of them as soon as its device is done."""
    by_device: dict[str, dict[str, Any]] = {}
    lock = threading.Lock()

    def finished_reports() -> list[dict[str, Any]]:
        return [by_device[device.id] for device in devices if device.id in by_device]

    def run_group(group: list[Device]) -> None:
        for device in group:
            if report := run(device):
                with lock:
                    by_device[device.id] = report
                    write_reports(output, [*first_reports, *finished_reports()])

    groups = by_machine(devices)
    with ThreadPoolExecutor(max_workers=max(1, len(groups))) as pool:
        list(pool.map(run_group, groups))
    return finished_reports()


def measure(command: str, args: argparse.Namespace, bundle_name: str = "{platform}", first_reports: Iterable[dict[str, Any]] = (), **job_options: Any) -> tuple[list[dict[str, Any]], bool]:
    """The reports of the selected devices, and whether every device has one."""
    apply_adb_host(args.adb_host)
    devices = select_devices(args, default_all=False)
    if args.runtime == "v8" and any(device.kind == "simulator" for device in devices):
        print("Without the iOS Simulator, where V8 doesn't work", file=sys.stderr)
        devices = [device for device in devices if device.kind != "simulator"]
    bundles = {platform: compile_benchmark(bundle_name.format(platform=platform)) for platform in sorted({device.platform for device in devices})}
    reports = measure_devices(devices, lambda device: _run_in_worker(command, device, job_of(device, args, bundles[device.platform]) | job_options), args.output, first_reports)
    return reports, len(reports) == len(devices)


def device_table(reports: list[dict[str, Any]], title: str, unit: str, cell: Callable[[dict[str, Any]], str]) -> str:
    names = list(dict.fromkeys(result["name"] for report in reports for result in report["results"]))
    by_name = [{result["name"]: result for result in report["results"]} for report in reports]
    lines = [f"| {title} | " + " | ".join(f"{report['device']} ({unit})" for report in reports) + " |", "| --- |" + " ---: |" * len(reports)]
    lines += [f"| {name} | " + " | ".join(cell(results[name]) if name in results else "-" for results in by_name) + " |" for name in names]
    return "\n".join(lines)


def benchmark_parser(description: str | None, *, case_example: str, without_cmodule: str = "swizzled Objective-C methods") -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=description)
    add_common_args(parser)
    add_selection_args(parser, allow_all=True)
    parser.add_argument("-k", dest="pattern", help=f"Only run the cases whose name contains this text, e.g. {case_example}")
    parser.add_argument("--runtime", choices=("qjs", "v8"), default="qjs", help="JavaScript runtime (default: qjs, as frooky's)")
    parser.add_argument("--without-cmodule", action="store_true", help=f"Hook as on an iPhone without a jailbreak: {without_cmodule}")
    parser.add_argument("-o", "--output", type=Path, help="Write every measurement to this JSON file")
    return parser
