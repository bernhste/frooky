"""iOS Simulator helpers: apps run as local macOS processes and must be launched via xcrun simctl because Frida cannot spawn them."""

from __future__ import annotations

import re
import shutil
import subprocess
from typing import Optional

import frida

# Simulator container path segment, e.g. ~/Library/Developer/CoreSimulator/Devices/<UDID>/data/...
_SIMULATOR_DATA = "/CoreSimulator/Devices/"


def is_mac(device: frida.Device) -> bool:
    if device.type != "local":
        return False
    try:
        return device.query_system_parameters().get("os", {}).get("id") == "macos"
    except Exception:
        return False


def is_simulator_process(device: frida.Device, pid: int) -> bool:
    try:
        processes = device.enumerate_processes(pids=[pid], scope="full")
    except Exception:
        return False
    return any(_SIMULATOR_DATA in str(process.parameters.get("path", "")) for process in processes)


def _simctl(*args: str, timeout: float = 60) -> Optional[str]:
    xcrun = shutil.which("xcrun")
    if xcrun is None:
        return None
    try:
        result = subprocess.run([xcrun, "simctl", *args], capture_output=True, text=True, timeout=timeout)
    except (OSError, subprocess.TimeoutExpired):
        return None
    return result.stdout if result.returncode == 0 else None


def _is_bundle_id(bundle_id: str) -> bool:
    # Reject leading '-' so simctl does not parse the bundle ID as an option.
    return bool(bundle_id) and not bundle_id.startswith("-")


def is_installed(bundle_id: str) -> bool:
    if not _is_bundle_id(bundle_id):
        return False
    return _simctl("get_app_container", "booted", bundle_id) is not None


def launch(bundle_id: str) -> int:
    if not _is_bundle_id(bundle_id):
        raise RuntimeError(f"Not a bundle ID: {bundle_id}")
    output = _simctl("launch", "--terminate-running-process", "booted", bundle_id)
    # Example output: "org.example.app: 12345".
    match = re.search(r":\s*(\d+)\s*$", (output or "").strip())
    if match is None:
        raise RuntimeError(f"Could not launch {bundle_id} in the booted iOS Simulator (xcrun simctl launch)")
    return int(match.group(1))


def find_running_app(bundle_id: str) -> Optional[int]:
    output = _simctl("spawn", "booted", "launchctl", "list")
    for line in (output or "").splitlines():
        # Example line: "12345  0  UIKitApplication:org.example.app[1a2b][rb-legacy]".
        parts = line.split()
        if len(parts) >= 3 and parts[0].isdigit() and parts[2].startswith(f"UIKitApplication:{bundle_id}["):
            return int(parts[0])
    return None
