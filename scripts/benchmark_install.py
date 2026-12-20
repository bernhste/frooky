#!/usr/bin/env python3
"""Measure how long frooky takes to install hooks, per hook kind and pattern, on Android and iOS devices (docs/develop.md)."""

from __future__ import annotations

import argparse
import json
import statistics
import subprocess
import sys
import threading
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import frida
from benchmark_hooks import APP_GONE, App, compile_benchmark, format_ns, job_of, machine_of, markdown_table
from devices import _add_common_args, _add_selection_args, _apply_adb_host, _select_devices

TABLES = {
    "totalNs": "Until all hooks are installed",
    "installNs": "Of this, installing them",
    "longestWaitNs": "Longest wait of another thread",
}
ROUND_TIMEOUT = 60


def install_once(app: App, index: int) -> dict[str, Any]:
    script = app.session.create_script(Path(app.job["bundle"]).read_text(encoding="utf-8"), runtime=app.job["runtime"])
    script.load()
    exports = script.exports_sync
    if app.job["without_cmodule"]:
        exports.disable_c_module()
    timer = threading.Timer(ROUND_TIMEOUT, app.session.detach)
    timer.start()
    try:
        try:
            return exports.install(index)
        finally:
            exports.detach()
            script.unload()
    finally:
        timer.cancel()


def combine_rounds(name: str, rounds: list[dict[str, Any]]) -> dict[str, Any]:
    return {"name": name, "hooks": rounds[0]["hooks"], **{times: [result[times] for result in rounds] for times in TABLES}}


def run_worker(job: dict[str, Any]) -> dict[str, Any]:
    app = App(job)
    results = []
    for index, name in enumerate(app.exports.case_names()):
        if job["pattern"] and job["pattern"].lower() not in name.lower():
            continue
        try:
            results.append(combine_rounds(name, [install_once(app, index) for _ in range(job["rounds"])]))
        except frida.core.RPCException as err:
            results.append({"name": name, "error": str(err).splitlines()[0]})
        except APP_GONE as err:
            results.append({"name": name, "error": f"the app ended: {err}"})
            app.stop()
            app.start()
        print(f"{job['title']}: {describe(results[-1])}", file=sys.stderr, flush=True)
    app.stop()
    return {"device": job["title"], "results": results}


def describe(result: dict[str, Any]) -> str:
    if error := result.get("error"):
        return f"{result['name']}: {error}"
    times = ", ".join(format_ns(statistics.median(result[name])) for name in TABLES)
    return f"{result['name']}: {times} for {result['hooks']} hooked methods or functions"


def run_job(job: dict[str, Any], env: dict[str, str]) -> dict[str, Any] | None:
    process = subprocess.run([sys.executable, __file__, "--worker", json.dumps(job)], env=env, stdout=subprocess.PIPE, text=True)
    return json.loads(process.stdout) if process.returncode == 0 else None


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    _add_common_args(parser)
    _add_selection_args(parser, allow_all=True)
    parser.add_argument("-k", dest="pattern", help="Only run the cases whose name contains this text, e.g. java")
    parser.add_argument("--runtime", choices=("qjs", "v8"), default="qjs", help="JavaScript runtime (default: qjs, as frooky's)")
    parser.add_argument("--without-cmodule", action="store_true", help="Hook as on an iPhone without a jailbreak: swizzled Objective-C methods")
    parser.add_argument("--rounds", type=int, default=3, help="Measurements per case, of which the median is shown (default: 3)")
    parser.add_argument("-o", "--output", type=Path, help="Write every measurement to this JSON file")
    return parser


def main() -> int:
    if sys.argv[1:2] == ["--worker"]:
        print(json.dumps(run_worker(json.loads(sys.argv[2]))))
        return 0
    args = build_parser().parse_args()
    args.round_ms = None
    _apply_adb_host(args.adb_host)
    devices = _select_devices(args, default_all=False)
    bundles = {platform: compile_benchmark(f"install-{platform}") for platform in sorted({device.platform for device in devices})}

    # Devices on the same machine would slow each other down.
    by_machine = defaultdict(list)
    for device in devices:
        by_machine[machine_of(device)].append(device)
    with ThreadPoolExecutor(max_workers=max(1, len(by_machine))) as pool:
        groups = pool.map(lambda group: [run_job(job_of(device, args, bundles[device.platform]), device.env()) for device in group], by_machine.values())
        reports = [report for group in groups for report in group if report]

    if args.output:
        args.output.write_text(json.dumps(reports, indent=2) + "\n", encoding="utf-8")
    print("\n\n".join(markdown_table(reports, title, times, "ms") for times, title in TABLES.items()))
    return 0 if len(reports) == len(devices) else 1


if __name__ == "__main__":
    raise SystemExit(main())
