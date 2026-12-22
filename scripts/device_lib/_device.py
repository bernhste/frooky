from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

from device_lib._ios_host_discovery import GADGET_DEFAULT_PORT

ROOT = Path(__file__).resolve().parents[2]
AGENT_DIR = ROOT / "frooky" / "agent"
ANDROID_TARGET_APPS_DIR = ROOT / "tests" / "target-apps" / "android"
IOS_TARGET_APPS_DIR = ROOT / "tests" / "target-apps" / "ios"
DEFAULT_ANDROID_PACKAGE_ID = "value_passing_java.frooky.target.app"
DEFAULT_IOS_BUNDLE_ID = "value_passing.frooky.target.app"
ADB_TIMEOUT = 30
ADB_DEFAULT_PORT = 5037
WDA_DEFAULT_PORT = 8100


@dataclass
class Device:
    id: str
    platform: str  # "android" | "ios"
    kind: str  # "emulator" | "device" | "simulator"
    frida_mode: str  # "server" | "local" | "gadget"
    name: str = ""
    os_version: str = ""
    api_level: str = ""
    arch: str = ""
    state: str = "unknown"
    frida_device: str | None = None
    frida_host: str | None = None
    frida_target: str | None = None
    appium_udid: str | None = None
    team_id: str | None = None
    sdk_version: str = ""
    bundle_id: str | None = None
    # `host:port` of the adb server the device is attached to; None for the server of the environment.
    adb_server: str | None = None
    # From frooky-devices.yaml: `id` is the entry's name.
    configured: bool = False

    @property
    def serial(self) -> str:
        return self.frida_device or self.id

    def env(self) -> dict[str, str]:
        env = dict(os.environ)
        if self.adb_server:
            # adb and frida both read it, but frida uses one adb server per process: pass this to subprocesses.
            env["ADB_SERVER_SOCKET"] = f"tcp:{self.adb_server}"
        return env

    def frida_address_label(self) -> str:
        if self.frida_host:
            target = f" -n {self.frida_target}" if self.frida_target else ""
            return f"{self.frida_host}{target}"
        if self.frida_device:
            return f"{self.frida_device} @ {self.adb_server}" if self.adb_server else self.frida_device
        return self.frida_mode

    def version_label(self) -> str:
        if self.platform == "android" and self.os_version:
            return f"A{self.os_version}_{self.api_level}" if self.api_level else f"A{self.os_version}"
        if self.platform == "ios" and self.os_version:
            return f"iOS{self.os_version}"
        return ""

    def title(self) -> str:
        if self.platform == "android" and self.os_version:
            api = f", API {self.api_level}" if self.api_level else ""
            return f"{self.id} (Android {self.os_version}{api})"
        if self.platform == "ios":
            os_part = f"iOS {self.os_version}" if self.os_version else "iOS"
            return f"{self.id} ({os_part}, {self.kind}/{self.frida_mode})"
        return self.id


def android_device(device_id: str, serial: str, *, adb_server: str | None = None, configured: bool = False) -> Device:
    return Device(
        id=device_id,
        platform="android",
        kind="emulator" if serial.startswith("emulator-") else "device",
        frida_mode="server",
        frida_device=serial,
        appium_udid=serial,
        adb_server=adb_server,
        configured=configured,
    )


def with_port(address: str, default_port: int) -> str:
    return address if ":" in address else f"{address}:{default_port}"


def parse_host_port(address: str, default_port: int = GADGET_DEFAULT_PORT) -> tuple[str, int]:
    if ":" in address:
        host, port_s = address.rsplit(":", 1)
        return host, int(port_s)
    return address, default_port


def wda_url(frida_host: str) -> str:
    return f"http://{parse_host_port(frida_host)[0]}:{WDA_DEFAULT_PORT}"


def target_apps(platform: str = "android") -> list[str]:
    directory = ANDROID_TARGET_APPS_DIR if platform == "android" else IOS_TARGET_APPS_DIR
    marker = "MastgTest.kt" if platform == "android" else "MastgTest.swift"
    return sorted(path.name for path in directory.iterdir() if path.is_dir() and (path / marker).is_file())


def package_id(app: str) -> str:
    return f"{app.replace('-', '_')}.frooky.target.app"
