"""Helpers shared by the scripts in this folder: adb devices, Appium and the Android target apps.

Imported as `from _android import ...`: Python puts the folder of the script it runs on sys.path.
"""

from __future__ import annotations

import os
import subprocess
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TARGET_APPS_DIR = ROOT / "tests" / "target-apps" / "android"
ADB_TIMEOUT = 30  # seconds
APPIUM_DEFAULT = "127.0.0.1"
APPIUM_DEFAULT_PORT = 4723
APPIUM_DEFAULT_URL = os.environ.get("APPIUM_URL", f"http://{APPIUM_DEFAULT}:{APPIUM_DEFAULT_PORT}").rstrip("/")


def adb_devices() -> list[tuple[str, str]]:
    """(serial, state) of every device `adb devices` lists, e.g. `("emulator-5554", "device")`; empty if adb fails."""
    try:
        output = subprocess.run(["adb", "devices"], capture_output=True, text=True, timeout=ADB_TIMEOUT).stdout
    except (OSError, subprocess.SubprocessError):
        return []
    return [(parts[0], parts[1]) for parts in (line.split() for line in output.splitlines()[1:]) if len(parts) == 2]


def attached_serials() -> list[str]:
    """Serials of the devices adb can use, leaving out offline and unauthorized ones."""
    return [serial for serial, state in adb_devices() if state == "device"]


def with_port(address: str, default_port: int) -> str:
    """Appends default_port to an address without one, e.g. `192.168.1.189` -> `192.168.1.189:5037`."""
    return address if ":" in address else f"{address}:{default_port}"


def appium_server_url(address: str | None) -> str:
    """URL of the Appium server at `<ip>[:<port>]`, else APPIUM_DEFAULT_URL."""
    return f"http://{with_port(address, APPIUM_DEFAULT_PORT)}" if address else APPIUM_DEFAULT_URL


def appium_reachable(url: str) -> bool:
    try:
        with urllib.request.urlopen(f"{url}/status", timeout=5) as response:
            return response.status == 200
    except OSError:
        return False


def target_apps() -> list[str]:
    """Names of the target apps, e.g. `value-passing-java`."""
    return sorted(path.name for path in TARGET_APPS_DIR.iterdir() if path.is_dir() and path.name != "dist" and not path.name.startswith("."))


def package_id(app: str) -> str:
    """e.g. `value-passing-java` -> `value_passing_java.frooky.target.app`"""
    return f"{app.replace('-', '_')}.frooky.target.app"
