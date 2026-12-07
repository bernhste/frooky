"""The iOS Simulator: its apps run as processes of the Mac, so Frida reaches them through the local device, and
`xcrun simctl` launches them, as Frida can't spawn them."""

from __future__ import annotations

import re
import shutil
import subprocess
from typing import Optional

import frida

# the data of a simulator, e.g. `~/Library/Developer/CoreSimulator/Devices/<UDID>/data/Containers/Bundle/...`
_SIMULATOR_DATA = "/CoreSimulator/Devices/"


def is_mac(device: frida.Device) -> bool:
    """The local device of a Mac, which runs the apps of the iOS Simulator."""
    if device.type != "local":
        return False
    try:
        return device.query_system_parameters().get("os", {}).get("id") == "macos"
    except Exception:
        return False


def is_simulator_process(device: frida.Device, pid: int) -> bool:
    """Whether process `pid` of the local device is an app of an iOS Simulator."""
    try:
        processes = device.enumerate_processes(pids=[pid], scope="full")
    except Exception:
        return False
    return any(_SIMULATOR_DATA in str(process.parameters.get("path", "")) for process in processes)


def attach(device: frida.Device, pid: int) -> frida.Session:
    """Attach to app `pid` of the iOS Simulator, without Frida's exit monitor: it hooks `_exit`, which Frida doesn't
    resolve through the nested re-exports of the simulator's libSystem, so it hooks NULL and the app crashes as soon as
    the agent loads (https://github.com/frida/frida/issues/3800). Without it, events the agent sends right before the
    app exits can get lost."""
    return device.attach(pid, exit_monitor=False)


def _simctl(*args: str, timeout: float = 60) -> Optional[str]:
    """The output of `xcrun simctl <args>`, or None if it fails or there is no Xcode."""
    xcrun = shutil.which("xcrun")
    if xcrun is None:
        return None
    try:
        result = subprocess.run([xcrun, "simctl", *args], capture_output=True, text=True, timeout=timeout)
    except (OSError, subprocess.TimeoutExpired):
        return None
    return result.stdout if result.returncode == 0 else None


def _is_bundle_id(bundle_id: str) -> bool:
    """Whether `bundle_id` can be passed to simctl: a value starting with `-` would be read as an option."""
    return bool(bundle_id) and not bundle_id.startswith("-")


def is_installed(bundle_id: str) -> bool:
    """Whether the app is installed in the booted simulator."""
    if not _is_bundle_id(bundle_id):
        return False
    return _simctl("get_app_container", "booted", bundle_id) is not None


def launch(bundle_id: str) -> int:
    """Launch the app in the booted simulator, ending a running instance first, and return its PID."""
    if not _is_bundle_id(bundle_id):
        raise RuntimeError(f"Not a bundle ID: {bundle_id}")
    output = _simctl("launch", "--terminate-running-process", "booted", bundle_id)
    # e.g. `org.example.app: 12345`
    match = re.search(r":\s*(\d+)\s*$", (output or "").strip())
    if match is None:
        raise RuntimeError(f"Could not launch {bundle_id} in the booted iOS Simulator (xcrun simctl launch)")
    return int(match.group(1))


def find_running_app(bundle_id: str) -> Optional[int]:
    """The PID of the app if it runs in the booted simulator."""
    output = _simctl("spawn", "booted", "launchctl", "list")
    for line in (output or "").splitlines():
        # e.g. `12345  0  UIKitApplication:org.example.app[1a2b][rb-legacy]`
        parts = line.split()
        if len(parts) >= 3 and parts[0].isdigit() and parts[2].startswith(f"UIKitApplication:{bundle_id}["):
            return int(parts[0])
    return None
