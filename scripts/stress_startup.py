#!/usr/bin/env python3
"""Start an Android app with frooky again and again, with many hooks, and check that it always starts (docs/develop.md)."""

from __future__ import annotations

import argparse
import signal
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

from _benchmark import ANDROID_APP, measure_devices
from _device import Device
from _device_selection import add_common_args, add_selection_args, apply_adb_host, select_devices

START_TIMEOUT = 40
STOP_TIMEOUT = 30
# Time for what the app does after its first screen.
RUN_SECONDS = 1
RESUMED = '"method":"onResume"'
NO_ANSWER = "The agent didn't respond within"

HOOKS = """\
settings:
  installEarly: {install_early}
  javaStackTrace: true
  nativeStackTrace: true
hookCollections:
  - javaClass: android.app.Activity
    hooks: [onResume]
  - javaClass: javax.crypto.*
    settings:
      callerFilter: {{ not: {{ startsWith: com.example. }} }}
    hooks: ["*"]
  - javaClass: org.owasp.mastestapp.*
    hooks: ["*"]
  - module: libstartup*.so
    hooks: ["*"]
  - module: libcrypto.so
    hooks: ["EVP_*", "HMAC_*", "SHA256_*"]
  - module: libc.so
    settings:
      callerFilter: {{ startsWith: libstartup }}
      javaStackTrace: false
      nativeStackTrace: false
    hooks: [open, openat, read, close]
"""


def start_once(device: Device, install_early: bool, directory: Path) -> str | None:
    """Start the app with frooky and stop frooky again. Returns what went wrong."""
    hook_file, output, log_file = directory / "hooks.yaml", directory / "output.ndjson", directory / "frooky.log"
    hook_file.write_text(HOOKS.format(install_early=str(install_early).lower()), encoding="utf-8")
    output.unlink(missing_ok=True)
    frooky = Path(sys.executable).with_name("frooky")
    with log_file.open("w", encoding="utf-8") as log:
        process = subprocess.Popen([str(frooky), "-D", device.serial, "-f", ANDROID_APP, "-o", str(output), str(hook_file)], env=device.env(), stdout=log, stderr=subprocess.STDOUT)
        try:
            deadline = time.monotonic() + START_TIMEOUT
            while not (output.is_file() and RESUMED in output.read_text(encoding="utf-8", errors="replace")):
                if process.poll() is not None:
                    return failure("the app ended while it started", log_file)
                if time.monotonic() > deadline:
                    return failure(f"the app showed no screen within {START_TIMEOUT} s", log_file)
                time.sleep(0.2)
            time.sleep(RUN_SECONDS)
            if process.poll() is not None:
                return failure("the app ended after its first screen", log_file)
            process.send_signal(signal.SIGINT)
            try:
                code = process.wait(STOP_TIMEOUT)
            except subprocess.TimeoutExpired:
                return failure(f"frooky didn't stop within {STOP_TIMEOUT} s", log_file)
            if code != 0 or NO_ANSWER in log_file.read_text(encoding="utf-8", errors="replace"):
                return failure(f"frooky stopped with exit code {code}", log_file)
            return None
        finally:
            if process.poll() is None:
                process.kill()
                process.wait()


def failure(reason: str, log_file: Path) -> str:
    lines = [line.strip() for line in log_file.read_text(encoding="utf-8", errors="replace").splitlines() if line.strip()]
    return "\n    ".join([reason, *lines[-12:]])


def stress(device: Device, starts: int) -> dict[str, Any]:
    results = []
    for install_early in (False, True):
        title = f"{device.title()}: {'with' if install_early else 'without'} installEarly"
        failed = 0
        with tempfile.TemporaryDirectory() as directory:
            for start in range(1, starts + 1):
                if problem := start_once(device, install_early, Path(directory)):
                    failed += 1
                    print(f"FAILED {title}, start {start}: {problem}", flush=True)
        print(f"{title}: {starts - failed} of {starts} starts passed", flush=True)
        results.append({"name": f"{'with' if install_early else 'without'} installEarly", "starts": starts, "passed": starts - failed})
    return {"device": device.title(), "results": results}


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    add_common_args(parser)
    add_selection_args(parser, allow_all=True)
    parser.add_argument("-n", "--starts", type=int, default=20, help="Starts with and without installEarly each (default: 20)")
    parser.add_argument("-o", "--output", type=Path, help="Write how many starts passed to this JSON file")
    return parser


def main() -> int:
    args = build_parser().parse_args()
    apply_adb_host(args.adb_host)
    # Frida can't spawn an app with Gadget, e.g. on iOS.
    devices = [device for device in select_devices(args, default_all=False) if device.platform == "android" and device.frida_mode != "gadget"]
    if not devices:
        print("No Android device with frida-server selected", file=sys.stderr)
        return 1
    reports = measure_devices(devices, lambda device: stress(device, args.starts), args.output)
    return 1 if any(result["passed"] < result["starts"] for report in reports for result in report["results"]) else 0


if __name__ == "__main__":
    raise SystemExit(main())
