from __future__ import annotations

import json
import os
import re
import shutil
import socket
import subprocess
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterable

import yaml

ROOT = Path(__file__).resolve().parent.parent
ANDROID_TARGET_APPS_DIR = ROOT / "tests" / "target-apps" / "android"
IOS_TARGET_APPS_DIR = ROOT / "tests" / "target-apps" / "ios"
DEFAULT_CONFIG_PATH = ROOT / ".frooky-devices.yaml"
DEFAULT_IOS_BUNDLE_ID = "value_passing.frooky.target.app"

ADB_TIMEOUT = 30
APPIUM_DEFAULT = "127.0.0.1"
APPIUM_DEFAULT_PORT = 4723
APPIUM_DEFAULT_URL = os.environ.get("APPIUM_URL", f"http://{APPIUM_DEFAULT}:{APPIUM_DEFAULT_PORT}").rstrip("/")
# Seconds to wait for Gadget TCP port after Appium launches the app.
GADGET_PORT_TIMEOUT = 30

ANDROID_PROPS = ("ro.build.version.release", "ro.build.version.sdk", "ro.product.cpu.abi", "ro.product.model")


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
    bundle_id: str | None = None
    source: str = "discovered"

    def frida_cli_args(self) -> list[str]:
        if self.frida_host:
            return ["-H", self.frida_host]
        if self.frida_device:
            return ["-D", self.frida_device]
        if self.frida_mode == "local":
            return ["-D", "local"]
        return []

    def frida_address_label(self) -> str:
        if self.frida_host:
            target = f" -n {self.frida_target}" if self.frida_target else ""
            return f"{self.frida_host}{target}"
        if self.frida_device:
            return self.frida_device
        return self.frida_mode

    def version_label(self) -> str:
        if self.platform == "android" and self.os_version:
            return f"A{self.os_version}_{self.api_level}" if self.api_level else f"A{self.os_version}"
        if self.platform == "ios" and self.os_version:
            return f"iOS{self.os_version}"
        return ""

    def safe_name(self) -> str:
        parts = [self.id, self.version_label()]
        return re.sub(r"[^\w.-]+", "_", "_".join(p for p in parts if p))

    def title(self) -> str:
        if self.platform == "android" and self.os_version:
            api = f", API {self.api_level}" if self.api_level else ""
            return f"{self.id} (Android {self.os_version}{api})"
        if self.platform == "ios":
            os_part = f"iOS {self.os_version}" if self.os_version else "iOS"
            return f"{self.id} ({os_part}, {self.kind}/{self.frida_mode})"
        return self.id

    def info_dict(self) -> dict[str, str]:
        info = {
            "ID": self.id,
            "Platform": self.platform,
            "Kind": self.kind,
            "Frida mode": self.frida_mode,
            "Frida target": self.frida_address_label(),
            "State": self.state,
        }
        if self.name:
            info["Model"] = self.name
        if self.os_version:
            info["OS"] = f"Android {self.os_version}" if self.platform == "android" else f"iOS {self.os_version}"
        if self.api_level:
            info["API level"] = self.api_level
        if self.arch:
            info["Arch"] = self.arch
        if self.appium_udid:
            info["Appium UDID"] = self.appium_udid
        if self.team_id:
            info["Team ID"] = self.team_id
        return info


def with_port(address: str, default_port: int) -> str:
    return address if ":" in address else f"{address}:{default_port}"


def parse_host_port(address: str, default_port: int = 27042) -> tuple[str, int]:
    if ":" in address:
        host, port_s = address.rsplit(":", 1)
        return host, int(port_s)
    return address, default_port


def tcp_reachable(address: str, default_port: int = 27042, timeout: float = 2.0) -> bool:
    host, port = parse_host_port(address, default_port)
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def wait_for_tcp(address: str, timeout: float = GADGET_PORT_TIMEOUT, default_port: int = 27042) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if tcp_reachable(address, default_port=default_port, timeout=1.0):
            return True
        time.sleep(0.25)
    return False


def wait_for_tcp_closed(address: str, timeout: float = 15.0, default_port: int = 27042) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if not tcp_reachable(address, default_port=default_port, timeout=0.5):
            return True
        time.sleep(0.2)
    return False


READ_IOS_BUNDLE_ID_JS = """
rpc.exports.bundleId = () => {
  if (Process.platform !== "darwin") return null;
  const getMain = new NativeFunction(Module.getGlobalExportByName("CFBundleGetMainBundle"), "pointer", []);
  const getId = new NativeFunction(Module.getGlobalExportByName("CFBundleGetIdentifier"), "pointer", ["pointer"]);
  const getCStr = new NativeFunction(Module.getGlobalExportByName("CFStringGetCString"), "bool", ["pointer", "pointer", "long", "uint32"]);
  const main = getMain();
  if (main.isNull()) return null;
  const cfId = getId(main);
  if (cfId.isNull()) return null;
  const buf = Memory.alloc(256);
  return getCStr(cfId, buf, 256, 0x08000100) ? buf.readUtf8String() : null;
};
"""


def frida_gadget_ready(address: str, target: str = "Gadget", default_port: int = 27042) -> bool:
    if not tcp_reachable(address, default_port=default_port, timeout=1.0):
        return False
    try:
        import frida

        remote = frida.get_device_manager().add_remote_device(address)
        return target in {proc.name for proc in remote.enumerate_processes()}
    except Exception:
        return False


def frida_gadget_bundle_id(address: str, target: str = "Gadget", default_port: int = 27042) -> str | None:
    if not tcp_reachable(address, default_port=default_port, timeout=1.0):
        return None
    session = None
    try:
        import frida

        remote = frida.get_device_manager().add_remote_device(address)
        session = remote.attach(target)
        script = session.create_script(READ_IOS_BUNDLE_ID_JS)
        script.load()
        return script.exports_sync.bundle_id()
    except Exception:
        return None
    finally:
        if session is not None:
            try:
                session.detach()
            except Exception:
                pass


def wait_for_frida_gadget(address: str, target: str = "Gadget", timeout: float = GADGET_PORT_TIMEOUT, default_port: int = 27042) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if frida_gadget_ready(address, target=target, default_port=default_port):
            return True
        time.sleep(0.25)
    return False


def ios_target_bundle_ids(extra: Iterable[str | None] = ()) -> list[str]:
    bundles = [package_id(app) for app in target_apps("ios")]
    bundles.extend(b for b in extra if b)
    return list(dict.fromkeys(bundles))


def _ios_active_bundle_id(appium_url: str, session_id: str) -> str | None:
    code, res = _appium_request(
        appium_url,
        "POST",
        f"/session/{session_id}/execute/sync",
        {"script": "mobile: activeAppInfo", "args": []},
        timeout=15.0,
    )
    if code != 200 or not isinstance(res, dict):
        return None
    value = res.get("value")
    return value.get("bundleId") if isinstance(value, dict) else None


def _wait_for_ios_active_bundle(appium_url: str, session_id: str, bundle_id: str, timeout: float = 15.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        active = _ios_active_bundle_id(appium_url, session_id)
        if active is None or active == bundle_id:
            return True
        time.sleep(0.25)
    return False


def appium_server_url(address: str | None) -> str:
    if not address:
        return APPIUM_DEFAULT_URL
    if address.startswith(("http://", "https://")):
        return address.rstrip("/")
    return f"http://{with_port(address, APPIUM_DEFAULT_PORT)}"


def appium_reachable(url: str) -> bool:
    try:
        with urllib.request.urlopen(f"{url}/status", timeout=5) as response:
            return response.status == 200
    except OSError:
        return False


def _appium_request(appium_url: str, method: str, path: str, body: dict[str, Any] | None = None, timeout: float = 60.0) -> tuple[int, Any]:
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(
        f"{appium_url.rstrip('/')}{path}",
        data=data,
        method=method,
        headers={"Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", errors="replace")
        try:
            return err.code, json.loads(raw)
        except json.JSONDecodeError:
            return err.code, raw


def appium_restart_app(appium_url: str, device: Device, bundle_id: str, retries: int = 2) -> None:
    caps: dict[str, Any] = {
        "platformName": "iOS" if device.platform == "ios" else "Android",
        "appium:automationName": "XCUITest" if device.platform == "ios" else "UiAutomator2",
        "appium:noReset": True,
        "appium:autoLaunch": False,
        "appium:newCommandTimeout": 120,
    }
    if device.appium_udid:
        caps["appium:udid"] = device.appium_udid
    elif device.platform == "android":
        caps["appium:udid"] = device.id
    if device.platform == "ios" and device.team_id:
        caps["appium:xcodeOrgId"] = device.team_id
        caps["appium:xcodeSigningId"] = "Apple Development"

    code, res = _appium_request(appium_url, "POST", "/session", {"capabilities": {"alwaysMatch": caps}}, timeout=120.0)
    if code != 200:
        msg = res.get("value", {}).get("message") if isinstance(res, dict) else res
        raise RuntimeError(f"Appium could not start session for {device.id}: HTTP {code} {msg}")

    session_id = res["value"]["sessionId"]
    gadget_target = device.frida_target or "Gadget"
    last_error = ""
    try:
        for _attempt in range(1, max(1, retries) + 1):
            if device.platform == "ios":
                active = _ios_active_bundle_id(appium_url, session_id)
                extra_active = active if active and active.endswith(".frooky.target.app") else None
                bundles_to_stop = ios_target_bundle_ids([device.bundle_id, bundle_id, extra_active])
                for candidate in bundles_to_stop:
                    _appium_request(appium_url, "POST", f"/session/{session_id}/appium/device/terminate_app", {"bundleId": candidate}, timeout=30.0)
            else:
                bundles_to_stop = [bundle_id]
                _appium_request(appium_url, "POST", f"/session/{session_id}/appium/device/terminate_app", {"appId": bundle_id}, timeout=30.0)

            if device.frida_mode == "gadget" and device.frida_host:
                if not wait_for_tcp_closed(device.frida_host):
                    last_error = f"Frida Gadget port {device.frida_host} stayed open after terminating {', '.join(bundles_to_stop)}"
                    continue

            payload = {"bundleId": bundle_id} if device.platform == "ios" else {"appId": bundle_id}
            act_code, act_res = _appium_request(appium_url, "POST", f"/session/{session_id}/appium/device/activate_app", payload, timeout=30.0)
            if act_code != 200:
                msg = act_res.get("value", {}).get("message") if isinstance(act_res, dict) else act_res
                last_error = f"Appium could not activate {bundle_id} on {device.id}: HTTP {act_code} {msg}"
                continue

            if device.platform == "ios" and not _wait_for_ios_active_bundle(appium_url, session_id, bundle_id):
                last_error = f"{bundle_id} did not become the active foreground app on {device.id}"
                continue

            if device.frida_mode == "gadget" and device.frida_host:
                if not wait_for_frida_gadget(device.frida_host, target=gadget_target, timeout=GADGET_PORT_TIMEOUT):
                    last_error = f"Frida Gadget ({gadget_target}) did not respond on {device.frida_host} within {GADGET_PORT_TIMEOUT}s after launching {bundle_id}"
                    continue
                if device.platform == "ios":
                    active_after = _ios_active_bundle_id(appium_url, session_id)
                    if active_after is not None and active_after != bundle_id:
                        last_error = f"Expected {bundle_id} in foreground on {device.id}, found {active_after}"
                        continue
                    on_device_id = frida_gadget_bundle_id(device.frida_host, target=gadget_target)
                    if on_device_id != bundle_id:
                        last_error = f"On-device Gadget bundle ID mismatch on {device.id}: expected {bundle_id}, got {on_device_id}"
                        continue

            return
        raise RuntimeError(last_error or f"Failed to restart {bundle_id} on {device.id}")
    finally:
        try:
            _appium_request(appium_url, "DELETE", f"/session/{session_id}", timeout=15.0)
        except OSError:
            pass


def adb_devices() -> list[tuple[str, str]]:
    try:
        output = subprocess.run(["adb", "devices"], capture_output=True, text=True, timeout=ADB_TIMEOUT).stdout
    except (OSError, subprocess.SubprocessError):
        return []
    return [(parts[0], parts[1]) for parts in (line.split() for line in output.splitlines()[1:]) if len(parts) == 2]


def attached_serials() -> list[str]:
    return [serial for serial, state in adb_devices() if state == "device"]


def _probe_android_device(serial: str, state: str) -> Device:
    kind = "emulator" if serial.startswith("emulator-") else "device"
    if state != "device":
        return Device(id=serial, platform="android", kind=kind, frida_mode="server", state=state, frida_device=serial, appium_udid=serial)
    cmd = "; ".join(f"getprop {prop}" for prop in ANDROID_PROPS)
    try:
        output = subprocess.run(["adb", "-s", serial, "shell", cmd], capture_output=True, text=True, timeout=ADB_TIMEOUT).stdout
    except (OSError, subprocess.SubprocessError):
        return Device(id=serial, platform="android", kind=kind, frida_mode="server", state="timeout", frida_device=serial, appium_udid=serial)
    values = (output.replace("\r", "").split("\n") + [""] * len(ANDROID_PROPS))[: len(ANDROID_PROPS)]
    os_version, api_level, arch, model = values
    return Device(
        id=serial,
        platform="android",
        kind=kind,
        frida_mode="server",
        name=model,
        os_version=os_version,
        api_level=api_level,
        arch=arch,
        state="ready",
        frida_device=serial,
        appium_udid=serial,
    )


def discover_android_devices() -> list[Device]:
    raw = adb_devices()
    if not raw:
        return []
    with ThreadPoolExecutor() as pool:
        devices = list(pool.map(lambda entry: _probe_android_device(*entry), raw))
    devices.sort(key=lambda d: (not d.api_level.isdigit(), int(d.api_level) if d.api_level.isdigit() else 0, d.id))
    return devices


def discover_ios_simulators() -> list[Device]:
    xcrun = shutil.which("xcrun")
    if not xcrun:
        return []
    try:
        result = subprocess.run([xcrun, "simctl", "list", "devices", "booted", "-j"], capture_output=True, text=True, timeout=15)
    except (OSError, subprocess.SubprocessError):
        return []
    if result.returncode != 0:
        return []
    try:
        data = json.loads(result.stdout)
    except json.JSONDecodeError:
        return []
    devices: list[Device] = []
    for runtime, entries in data.get("devices", {}).items():
        if "iOS" not in runtime:
            continue
        match = re.search(r"iOS-(\d+)-(\d+)", runtime)
        os_version = f"{match.group(1)}.{match.group(2)}" if match else ""
        for entry in entries:
            if entry.get("state") != "Booted":
                continue
            udid = entry.get("udid", "")
            devices.append(
                Device(
                    id=udid,
                    platform="ios",
                    kind="simulator",
                    frida_mode="local",
                    name=entry.get("name", "iOS Simulator"),
                    os_version=os_version,
                    arch=os.uname().machine,
                    state="booted",
                    appium_udid=udid,
                    bundle_id=DEFAULT_IOS_BUNDLE_ID,
                )
            )
    return devices


def probe_remote_frida(device: Device) -> Device:
    if not device.frida_host:
        return device
    if not tcp_reachable(device.frida_host, timeout=2.0):
        device.state = "offline (port closed)"
        return device
    try:
        import frida

        remote = frida.get_device_manager().add_remote_device(device.frida_host)
        params = remote.query_system_parameters()
        os_info = params.get("os", {})
        device.os_version = device.os_version or str(os_info.get("version", ""))
        device.arch = device.arch or str(params.get("arch", ""))
        device.name = device.name or str(params.get("name", ""))
        procs = [p.name for p in remote.enumerate_processes()]
        target = device.frida_target or "Gadget"
        device.state = f"ready ({target})" if target in procs else f"connected ({', '.join(procs) or 'no process'})"
    except Exception as err:
        device.state = f"frida error: {type(err).__name__}"
    return device


def load_configured_devices(config_path: Path | None = None, probe: bool = True) -> list[Device]:
    path = config_path or DEFAULT_CONFIG_PATH
    if not path.is_file():
        return []
    raw = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
    entries = raw.get("devices", raw) if isinstance(raw, dict) else raw
    if not entries:
        return []
    devices: list[Device] = []
    for entry in entries:
        platform = entry["platform"].lower()
        frida_mode = entry.get("fridaMode", "gadget" if entry.get("fridaHost") else "server")
        frida_host = entry.get("fridaHost")
        frida_target = entry.get("fridaTarget") or ("Gadget" if frida_mode == "gadget" else None)
        appium_udid = entry.get("appiumUdid")
        if appium_udid and appium_udid.startswith("<") and appium_udid.endswith(">"):
            appium_udid = None
        team_id = entry.get("teamId")
        if team_id and team_id.startswith("<") and team_id.endswith(">"):
            team_id = None
        device = Device(
            id=entry["id"],
            platform=platform,
            kind=entry.get("kind", "device"),
            frida_mode=frida_mode,
            name=entry.get("name", ""),
            os_version=entry.get("osVersion", ""),
            arch=entry.get("arch", ""),
            state="configured",
            frida_device=entry.get("fridaDevice"),
            frida_host=frida_host,
            frida_target=frida_target,
            appium_udid=appium_udid,
            team_id=team_id,
            bundle_id=entry.get("bundleId") or (DEFAULT_IOS_BUNDLE_ID if platform == "ios" else None),
            source="config",
        )
        devices.append(device)
    if probe and devices:
        with ThreadPoolExecutor() as pool:
            devices = list(pool.map(probe_remote_frida, devices))
    return devices


def discover_devices(config_path: Path | None = None, platform: str | None = None, probe_remote: bool = True) -> list[Device]:
    discovered: list[Device] = []
    if platform in (None, "android"):
        discovered.extend(discover_android_devices())
    if platform in (None, "ios"):
        discovered.extend(discover_ios_simulators())

    configured = [d for d in load_configured_devices(config_path, probe=probe_remote) if platform in (None, d.platform)]

    # Configured entries override discovered simulators/devices that share an ID or Appium UDID.
    overridden_ids = {d.id for d in configured} | {d.appium_udid for d in configured if d.appium_udid}
    merged = [d for d in discovered if d.id not in overridden_ids and (not d.appium_udid or d.appium_udid not in overridden_ids)]
    merged.extend(configured)
    return merged


def target_apps(platform: str = "android") -> list[str]:
    directory = ANDROID_TARGET_APPS_DIR if platform == "android" else IOS_TARGET_APPS_DIR
    return sorted(path.name for path in directory.iterdir() if path.is_dir() and path.name not in ("dist", "__pycache__") and not path.name.startswith("."))


def package_id(app: str) -> str:
    return f"{app.replace('-', '_')}.frooky.target.app"
