#!/usr/bin/env python3
"""Start an Android app with frooky again and again, with many hooks, and check that it always starts (docs/develop.md)."""

from __future__ import annotations

import argparse
import signal
import subprocess
import sys
import tempfile
import time
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from _devices import Device
from benchmark_hooks import ANDROID_APP, machine_of
from devices import _add_common_args, _add_selection_args, _apply_adb_host, _select_devices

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


def stress(device: Device, starts: int) -> int:
    failures = 0
    for install_early in (False, True):
        title = f"{device.title()}: {'with' if install_early else 'without'} installEarly"
        failed = 0
        with tempfile.TemporaryDirectory() as directory:
            for start in range(1, starts + 1):
                if problem := start_once(device, install_early, Path(directory)):
                    failed += 1
                    print(f"FAILED {title}, start {start}: {problem}", flush=True)
        print(f"{title}: {starts - failed} of {starts} starts passed", flush=True)
        failures += failed
    return failures


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    _add_common_args(parser)
    _add_selection_args(parser, allow_all=True)
    parser.add_argument("-n", "--starts", type=int, default=20, help="Starts with and without installEarly each (default: 20)")
    return parser


def main() -> int:
    args = build_parser().parse_args()
    _apply_adb_host(args.adb_host)
    # Frida can't spawn an app with Gadget, e.g. on iOS.
    devices = [device for device in _select_devices(args, default_all=False) if device.platform == "android" and device.frida_mode != "gadget"]
    if not devices:
        print("No Android device with frida-server selected", file=sys.stderr)
        return 1
    by_machine: dict[str, list[Device]] = defaultdict(list)
    for device in devices:
        by_machine[machine_of(device)].append(device)
    with ThreadPoolExecutor(max_workers=len(by_machine)) as pool:
        failures = sum(pool.map(lambda group: sum(stress(device, args.starts) for device in group), by_machine.values()))
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
