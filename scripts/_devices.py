from __future__ import annotations

import atexit
import http.client
import json
import os
import plistlib
import re
import select
import shutil
import socket
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Iterable, TypeVar

from _ios_host_discovery import (
    IOS_DISCOVERY_DEFAULT_PORT,
    UsbmuxRelayManager,
    collect_local_ios_devices,
    detect_installed_appium_drivers,
)

T = TypeVar("T")

ROOT = Path(__file__).resolve().parent.parent
ANDROID_TARGET_APPS_DIR = ROOT / "tests" / "target-apps" / "android"
IOS_TARGET_APPS_DIR = ROOT / "tests" / "target-apps" / "ios"
DEFAULT_ANDROID_PACKAGE_ID = "value_passing_java.frooky.target.app"
DEFAULT_IOS_BUNDLE_ID = "value_passing.frooky.target.app"
DEVICE_CONFIG_PATH = ROOT / "frooky-devices.yaml"
DEVICE_CONFIG_KEYS: dict[str, type] = {"gadget": str, "simulator": bool, "adb": str, "serial": str}

ADB_TIMEOUT = 30
ADB_DEFAULT_PORT = 5037
GADGET_DEFAULT_PORT = 27042
WDA_DEFAULT_PORT = 8100
APPIUM_DEFAULT = "127.0.0.1"
APPIUM_DEFAULT_PORT = 4723
APPIUM_DEFAULT_URL = os.environ.get("APPIUM_URL", f"http://{APPIUM_DEFAULT}:{APPIUM_DEFAULT_PORT}").rstrip("/")
# Seconds to wait for Gadget TCP port after Appium launches the app.
GADGET_PORT_TIMEOUT = 30
FRIDA_PROBE_TIMEOUT = 3.0
FRIDA_RPC_TIMEOUT = 5.0

ANDROID_PROPS = ("ro.build.version.release", "ro.build.version.sdk", "ro.product.cpu.abi", "ro.product.model")

_LOCAL_USB_RELAY = UsbmuxRelayManager(bind_host="127.0.0.1", base_port=0)
atexit.register(_LOCAL_USB_RELAY.close)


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
            return f"{self.frida_device} @ {self.adb_server}" if self.adb_server else self.frida_device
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


class DeviceConfigError(Exception):
    pass


def _config_address(where: str, key: str, address: str, default_port: int) -> str:
    match = re.fullmatch(r"[^\s:/]+(?::(\d{1,5}))?", address)
    if not match or (match[1] and not 0 < int(match[1]) < 65536):
        raise DeviceConfigError(f"{where}: '{key}' must be <host> or <host>:<port>, not '{address}'")
    return with_port(address, default_port)


def _configured_device(name: object, entry: object, file_name: str) -> Device:
    where = f"{file_name}: entry '{name}'"
    if not isinstance(name, str):
        raise DeviceConfigError(f"{where}: the name must be text, put it in quotes")
    if not isinstance(entry, dict):
        raise DeviceConfigError(f"{where}: expected {{ gadget: <host> }} or {{ adb: <host>, serial: <serial> }}")
    for key, value in entry.items():
        if key not in DEVICE_CONFIG_KEYS:
            raise DeviceConfigError(f"{where}: unknown key '{key}' (allowed: {', '.join(DEVICE_CONFIG_KEYS)})")
        if not isinstance(value, DEVICE_CONFIG_KEYS[key]):
            expected = "true or false" if DEVICE_CONFIG_KEYS[key] is bool else "text, put it in quotes"
            raise DeviceConfigError(f"{where}: '{key}' must be {expected}")
    if ("gadget" in entry) == ("adb" in entry):
        raise DeviceConfigError(f"{where}: needs either 'gadget' or 'adb'")

    if "gadget" in entry:
        if "serial" in entry:
            raise DeviceConfigError(f"{where}: 'serial' only applies to 'adb'")
        return Device(
            id=name,
            platform="ios",
            kind="simulator" if entry.get("simulator") else "device",
            frida_mode="gadget",
            frida_host=_config_address(where, "gadget", entry["gadget"], GADGET_DEFAULT_PORT),
            frida_target="Gadget",
            bundle_id=DEFAULT_IOS_BUNDLE_ID,
            configured=True,
        )

    if "simulator" in entry:
        raise DeviceConfigError(f"{where}: 'simulator' only applies to 'gadget'")
    serial = entry.get("serial")
    if not serial:
        raise DeviceConfigError(f"{where}: 'adb' needs the 'serial' of the device")
    return _android_device(name, serial, adb_server=_config_address(where, "adb", entry["adb"], ADB_DEFAULT_PORT), configured=True)


def load_device_config(path: Path | None = None) -> list[Device]:
    path = path or DEVICE_CONFIG_PATH
    if not path.is_file():
        return []
    import yaml

    try:
        raw = yaml.safe_load(path.read_text(encoding="utf-8"))
    except yaml.YAMLError as err:
        raise DeviceConfigError(f"{path.name}: not valid YAML: {err}") from err
    if raw is None:
        return []
    if not isinstance(raw, dict):
        raise DeviceConfigError(f"{path.name}: expected entries such as `<name>: {{ gadget: <host> }}`")
    return [_configured_device(name, entry, path.name) for name, entry in raw.items()]


def tcp_reachable(address: str, default_port: int = 27042, timeout: float = 2.0) -> bool:
    host, port = parse_host_port(address, default_port)
    try:
        with socket.create_connection((host, port), timeout=timeout) as sock:
            # Docker Desktop's host.docker.internal proxy completes the TCP handshake in the VM
            # before dialing the host port and closes with EOF immediately on ECONNREFUSED.
            readable, _, _ = select.select([sock], [], [], min(timeout, 0.2))
            if readable:
                return len(sock.recv(1, socket.MSG_PEEK)) > 0
            return True
    except OSError:
        return False


def _probe_frida_websocket(address: str, default_port: int = 27042, timeout: float = 2.0) -> str:
    host, port = parse_host_port(address, default_port)
    try:
        sock = socket.create_connection((host, port), timeout=timeout)
    except OSError:
        return "closed"
    with sock:
        try:
            sock.settimeout(timeout)
            sock.sendall((f"GET /ws HTTP/1.1\r\nHost: {host}:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n").encode("ascii"))
            return "open" if sock.recv(256) else "closed"
        except TimeoutError:
            return "unresponsive"
        except OSError:
            return "closed"


def _run_frida_with_timeout(timeout: float, fn: Callable[[], T], *, remote_address: str | None = None) -> T:
    import frida

    cancellable = frida.Cancellable()
    timed_out = False

    def cancel() -> None:
        nonlocal timed_out
        timed_out = True
        cancellable.cancel()

    timer = threading.Timer(timeout, cancel)
    timer.daemon = True
    timer.start()
    try:
        with cancellable:
            return fn()
    except Exception as err:
        if timed_out:
            if remote_address:
                try:
                    frida.get_device_manager().remove_remote_device(remote_address)
                except Exception:
                    pass
            raise TimeoutError(f"Frida operation timed out after {timeout:.1f}s") from err
        raise
    finally:
        timer.cancel()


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
        if _probe_frida_websocket(address, default_port=default_port, timeout=1.0) == "closed":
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
    if _probe_frida_websocket(address, default_port=default_port, timeout=1.0) != "open":
        return False
    try:
        import frida

        def query() -> bool:
            remote = frida.get_device_manager().add_remote_device(address)
            return target in {proc.name for proc in remote.enumerate_processes()}

        return _run_frida_with_timeout(FRIDA_PROBE_TIMEOUT, query, remote_address=address)
    except Exception:
        return False


def frida_gadget_bundle_id(address: str, target: str = "Gadget", default_port: int = 27042) -> str | None:
    if _probe_frida_websocket(address, default_port=default_port, timeout=1.0) != "open":
        return None
    session = None
    try:
        import frida

        def read_bundle_id() -> str | None:
            nonlocal session
            remote = frida.get_device_manager().add_remote_device(address)
            session = remote.attach(target)
            script = session.create_script(READ_IOS_BUNDLE_ID_JS)
            script.load()
            return script.exports_sync.bundle_id()

        return _run_frida_with_timeout(FRIDA_RPC_TIMEOUT, read_bundle_id, remote_address=address)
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


APPIUM_REQUIRED_DRIVERS: dict[str, tuple[str, str]] = {
    "android": ("uiautomator2", 'appium driver install "uiautomator2@^10"'),
    "ios": ("xcuitest", 'appium driver install "xcuitest@^13"'),
}


def installed_appium_drivers(appium: str | None = None) -> list[str] | None:
    local = detect_installed_appium_drivers()
    if local is not None:
        return local
    url = ios_discovery_server_url(appium)
    if not url:
        return None
    try:
        with urllib.request.urlopen(f"{url.rstrip('/')}/health", timeout=2.0) as resp:
            if resp.status != 200:
                return None
            data = json.loads(resp.read().decode("utf-8"))
    except (OSError, ValueError, http.client.HTTPException):
        return None
    drivers = data.get("appium_drivers") if isinstance(data, dict) else None
    return [str(d) for d in drivers] if isinstance(drivers, list) else None


def verify_appium_ready(appium_url: str, platforms: Iterable[str] = (), *, appium: str | None = None) -> None:
    if not appium_reachable(appium_url):
        raise RuntimeError(f"Appium not reachable at {appium_url}/status (start host services with `.devcontainer/host-services.sh start` on the host, or pass --appium <ip>[:<port>])")
    drivers = installed_appium_drivers(appium)
    if drivers is None:
        return
    installed = {d.lower() for d in drivers}
    for plat in dict.fromkeys(platforms):
        req = APPIUM_REQUIRED_DRIVERS.get(plat)
        if req and req[0] not in installed:
            raise RuntimeError(f"Missing Appium '{req[0]}' driver for {plat} (installed: {', '.join(drivers) or 'none'}). Run on the host: `{req[1]} && .devcontainer/host-services.sh restart`")


def _format_appium_session_error(device: Device, code: int, raw_msg: object) -> str:
    msg = str(raw_msg or "")
    lower = msg.lower()
    if "could not find a driver for automationname" in lower or "no driver found" in lower:
        req = APPIUM_REQUIRED_DRIVERS.get(device.platform)
        if req:
            return f"Appium is missing the '{req[0]}' driver needed for {device.id}. Run on the host: `{req[1]} && .devcontainer/host-services.sh restart`"
    if device.platform == "ios" and device.kind == "device":
        if not device.team_id and not device.configured:
            return f"Appium could not provision WebDriverAgent for physical iOS device {device.id}: no Apple Development Team ID detected. Sign in under Xcode -> Settings -> Accounts on macOS or pass --team-id <TEAM_ID>."
        if "device is locked" in lower or "locked" in lower:
            return f"Appium could not launch WebDriverAgent on {device.id}: device screen is locked. Unlock the iOS device and retry."
        if "untrusted developer" in lower or "not been explicitly trusted" in lower:
            return f"Appium could not launch WebDriverAgent on {device.id}: developer certificate is untrusted on the device. Open Settings -> General -> VPN & Device Management on the device and trust your Apple Development profile."
        if "developer mode" in lower:
            return f"Appium could not launch WebDriverAgent on {device.id}: Developer Mode is not enabled. Enable Settings -> Privacy & Security -> Developer Mode on the device."
        if "xcodebuild failed with code 65" in lower:
            return f"Appium could not start session for {device.id}: HTTP {code} {msg} (check the host Xcode build output in `${{TMPDIR:-/tmp}}/frooky/appium.log` on macOS)"
    return f"Appium could not start session for {device.id}: HTTP {code} {msg}"


def _version_tuple(version: str) -> tuple[int, ...] | None:
    parts = re.findall(r"\d+", version)
    return tuple(int(p) for p in parts) if parts else None


def ios_wda_platform_version(device: Device) -> str | None:
    if device.platform != "ios" or device.kind != "device":
        return None
    os_ver = _version_tuple(device.os_version)
    sdk_ver = _version_tuple(device.sdk_version)
    if os_ver and sdk_ver and os_ver > sdk_ver:
        return device.sdk_version
    return None


def ios_wda_bundle_id(team_id: str) -> str:
    return os.environ.get("IOS_WDA_BUNDLE_ID") or f"frooky.{team_id.lower()}.WebDriverAgentRunner"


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
        if device.kind == "device":
            caps["appium:updatedWDABundleId"] = ios_wda_bundle_id(device.team_id)
            caps["appium:allowProvisioningDeviceRegistration"] = True
            caps["appium:showXcodeLog"] = True
    if wda_platform_version := ios_wda_platform_version(device):
        caps["appium:platformVersion"] = wda_platform_version

    code, res = _appium_request(appium_url, "POST", "/session", {"capabilities": {"alwaysMatch": caps}}, timeout=180.0)
    if code != 200:
        msg = res.get("value", {}).get("message") if isinstance(res, dict) else res
        raise RuntimeError(_format_appium_session_error(device, code, msg))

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


def adb_devices(env: dict[str, str] | None = None) -> list[tuple[str, str]]:
    try:
        output = subprocess.run(["adb", "devices"], capture_output=True, text=True, timeout=ADB_TIMEOUT, env=env).stdout
    except (OSError, subprocess.SubprocessError):
        return []
    return [(parts[0], parts[1]) for parts in (line.split() for line in output.splitlines()[1:]) if len(parts) == 2]


def attached_serials() -> list[str]:
    return [serial for serial, state in adb_devices() if state == "device"]


def _android_device(device_id: str, serial: str, *, adb_server: str | None = None, configured: bool = False) -> Device:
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


def _probe_android_device(device: Device, adb_state: str) -> Device:
    if adb_state != "device":
        device.state = adb_state
        return device
    cmd = "; ".join(f"getprop {prop}" for prop in ANDROID_PROPS)
    try:
        output = subprocess.run(["adb", "-s", device.serial, "shell", cmd], capture_output=True, text=True, timeout=ADB_TIMEOUT, env=device.env()).stdout
    except (OSError, subprocess.SubprocessError):
        device.state = "timeout"
        return device
    values = (output.replace("\r", "").split("\n") + [""] * len(ANDROID_PROPS))[: len(ANDROID_PROPS)]
    device.os_version, device.api_level, device.arch, device.name = values
    device.state = "ready"
    return device


def discover_android_devices() -> list[Device]:
    raw = adb_devices()
    if not raw:
        return []
    with ThreadPoolExecutor() as pool:
        devices = list(pool.map(lambda entry: _probe_android_device(_android_device(entry[0], entry[0]), entry[1]), raw))
    devices.sort(key=lambda d: (not d.api_level.isdigit(), int(d.api_level) if d.api_level.isdigit() else 0, d.id))
    return devices


def _probe_configured_device(device: Device, probe_remote: bool) -> Device:
    if device.adb_server:
        if not tcp_reachable(device.adb_server):
            device.state = f"offline (no adb server at {device.adb_server})"
            return device
        adb_state = dict(adb_devices(device.env())).get(device.serial, f"offline ({device.serial} not attached)")
        return _probe_android_device(device, adb_state)
    if probe_remote and device.frida_host:
        probe_remote_frida(device)
        # The Gadget only listens while the app runs, so its port alone doesn't tell whether the device is reachable.
        wda_ready = appium_reachable(wda_url(device.frida_host))
        if device.state.startswith("ready"):
            device.state = "ready (app open)" if wda_ready else "ready (app open, no WebDriverAgent)"
        elif device.state == "offline (port closed)":
            device.state = "ready (app closed)" if wda_ready else "offline (no WebDriverAgent)"
        elif not wda_ready:
            device.state += ", no WebDriverAgent"
    return device


def wda_url(frida_host: str) -> str:
    return f"http://{parse_host_port(frida_host)[0]}:{WDA_DEFAULT_PORT}"


def probe_configured_devices(devices: list[Device], probe_remote: bool = True) -> list[Device]:
    if not devices:
        return []
    with ThreadPoolExecutor() as pool:
        return list(pool.map(lambda device: _probe_configured_device(device, probe_remote), devices))


def ios_discovery_server_url(appium: str | None = None) -> str | None:
    if env_url := os.environ.get("IOS_DISCOVERY_URL"):
        if env_url.startswith(("http://", "https://")):
            return env_url.rstrip("/")
        return f"http://{with_port(env_url, IOS_DISCOVERY_DEFAULT_PORT)}"
    raw_appium = appium or os.environ.get("APPIUM_URL")
    if raw_appium:
        host = urllib.parse.urlsplit(appium_server_url(raw_appium)).hostname
        if host:
            return f"http://{host}:{IOS_DISCOVERY_DEFAULT_PORT}"
    return None


def _fetch_remote_ios_devices(discovery_url: str, timeout: float = 2.0) -> list[dict[str, Any]]:
    try:
        with urllib.request.urlopen(f"{discovery_url.rstrip('/')}/devices", timeout=timeout) as resp:
            if resp.status != 200:
                return []
            data = json.loads(resp.read().decode("utf-8"))
    except (OSError, ValueError, http.client.HTTPException):
        return []
    items = data.get("devices") if isinstance(data, dict) else None
    return [item for item in items if isinstance(item, dict)] if isinstance(items, list) else []


def _probe_discovered_frida_hosts(devices: list[Device]) -> None:
    host_states = {id(d): d.state for d in devices if d.frida_host}
    sim_hosts = [d.frida_host for d in devices if d.kind == "simulator" and d.frida_host]
    ambiguous_sim_hosts = {h for h in sim_hosts if sim_hosts.count(h) > 1}
    to_probe = [d for d in devices if d.frida_host and d.frida_host not in ambiguous_sim_hosts]
    if not to_probe:
        return
    with ThreadPoolExecutor() as pool:
        list(pool.map(probe_remote_frida, to_probe))
    for dev in to_probe:
        if host_state := host_states.get(id(dev)):
            if dev.state == "offline (port closed)":
                dev.state = f"{host_state} (gadget offline)"
            elif dev.state == "unresponsive (timeout)":
                dev.state = f"{host_state} (gadget timeout)"


_LOOPBACK_OR_WILDCARD_HOSTS = {"", "127.0.0.1", "localhost", "::1", "0.0.0.0", "::"}


def _local_ios_device_bundle_meta(udid: str) -> tuple[str | None, str | None, str | None]:
    if not udid:
        return None, None, None
    app_dir = IOS_TARGET_APPS_DIR / "dist" / "device" / "value-passing.app"
    prov_path = app_dir / "embedded.mobileprovision"
    if not prov_path.is_file():
        return None, None, None
    try:
        raw = prov_path.read_bytes()
        match = re.search(rb"<\?xml.*?</plist>", raw, re.DOTALL)
        if not match:
            return None, None, None
        prov = plistlib.loads(match.group(0))
    except Exception:
        return None, None, None
    norm_udid = udid.replace("-", "").lower()
    provisioned = {str(dev).replace("-", "").lower() for dev in (prov.get("ProvisionedDevices") or [])}
    if norm_udid not in provisioned:
        return None, None, None

    teams = prov.get("TeamIdentifier") or []
    team_id = str(teams[0]) if isinstance(teams, list) and teams and teams[0] else None

    sdk_version: str | None = None
    info_path = app_dir / "Info.plist"
    if info_path.is_file():
        try:
            sdk_name = str(plistlib.loads(info_path.read_bytes()).get("DTSDKName") or "")
            if sdk_match := re.match(r"^iphoneos(\d+(?:\.\d+)*)$", sdk_name):
                sdk_version = sdk_match.group(1)
        except Exception:
            pass

    explicit_gadget_host: str | None = None
    cfg_path = app_dir / "FridaGadget.config"
    if cfg_path.is_file():
        try:
            interaction = json.loads(cfg_path.read_text(encoding="utf-8")).get("interaction") or {}
            address = str(interaction.get("address") or "").strip()
            port = int(interaction.get("port") or 27042)
            if address and address.lower() not in _LOOPBACK_OR_WILDCARD_HOSTS:
                explicit_gadget_host = f"{address}:{port}"
        except Exception:
            pass

    return team_id, sdk_version, explicit_gadget_host


def _physical_ios_device(item: dict[str, Any], host: str) -> Device:
    udid = str(item.get("udid") or item.get("id") or "")
    base_state = str(item.get("state") or "connected")
    bundle_team, bundle_sdk, explicit_gadget_host = _local_ios_device_bundle_meta(udid)
    relay_port = item.get("gadget_relay_port")
    if explicit_gadget_host:
        frida_host: str | None = explicit_gadget_host
    elif isinstance(relay_port, int) and relay_port > 0:
        frida_host = f"{host}:{relay_port}"
    else:
        frida_host = None
    state = base_state if frida_host or base_state != "connected" else f"{base_state} (plug in via USB or pass --frida-host)"
    raw_team = item.get("team_id")
    team_id = bundle_team or (raw_team if isinstance(raw_team, str) and raw_team else None)
    raw_sdk = item.get("sdk_version")
    sdk_version = (raw_sdk if isinstance(raw_sdk, str) and raw_sdk else None) or bundle_sdk or ""
    return Device(
        id=udid,
        platform="ios",
        kind="device",
        frida_mode="gadget",
        frida_host=frida_host,
        frida_target="Gadget" if frida_host else None,
        name=str(item.get("name") or "iOS Device"),
        os_version=str(item.get("os_version") or ""),
        arch=str(item.get("arch") or ""),
        state=state,
        appium_udid=udid,
        team_id=team_id,
        sdk_version=sdk_version,
        bundle_id=DEFAULT_IOS_BUNDLE_ID,
    )


def discover_ios_targets(*, appium: str | None = None, probe_remote: bool = True) -> list[Device]:
    if xcrun := shutil.which("xcrun"):
        raw = collect_local_ios_devices(xcrun)
        if any(item.get("kind") == "device" for item in raw):
            daemon_items = _fetch_remote_ios_devices(f"http://127.0.0.1:{IOS_DISCOVERY_DEFAULT_PORT}", timeout=0.5)
            daemon_ports = {str(d.get("udid")): d["gadget_relay_port"] for d in daemon_items if d.get("udid") and isinstance(d.get("gadget_relay_port"), int)}
            fallback_usb_udids = [str(item["udid"]) for item in raw if item.get("kind") == "device" and item.get("usb") and item.get("udid") not in daemon_ports]
            local_ports = _LOCAL_USB_RELAY.sync_devices(fallback_usb_udids)
            for item in raw:
                udid = str(item.get("udid") or "")
                if udid in daemon_ports:
                    item["gadget_relay_port"] = daemon_ports[udid]
                elif udid in local_ports:
                    item["gadget_relay_port"] = local_ports[udid]

        devices: list[Device] = []
        for item in raw:
            udid = str(item.get("udid") or "")
            if not udid:
                continue
            if item.get("kind") == "simulator":
                devices.append(
                    Device(
                        id=udid,
                        platform="ios",
                        kind="simulator",
                        frida_mode="local",
                        name=str(item.get("name") or "iOS Simulator"),
                        os_version=str(item.get("os_version") or ""),
                        arch=str(item.get("arch") or ""),
                        state=str(item.get("state") or "booted"),
                        appium_udid=udid,
                        bundle_id=DEFAULT_IOS_BUNDLE_ID,
                    )
                )
            else:
                devices.append(_physical_ios_device(item, "127.0.0.1"))
        if probe_remote:
            _probe_discovered_frida_hosts(devices)
        return devices

    url = ios_discovery_server_url(appium)
    if not url:
        return []
    raw = _fetch_remote_ios_devices(url)
    if not raw:
        return []

    host = urllib.parse.urlsplit(url).hostname or "host.docker.internal"
    devices = []
    for item in raw:
        udid = str(item.get("udid") or item.get("id") or "")
        if not udid:
            continue
        if item.get("kind") == "simulator":
            devices.append(
                Device(
                    id=udid,
                    platform="ios",
                    kind="simulator",
                    frida_mode="gadget",
                    frida_host=f"{host}:27042",
                    frida_target="Gadget",
                    name=str(item.get("name") or "iOS Simulator"),
                    os_version=str(item.get("os_version") or ""),
                    arch=str(item.get("arch") or ""),
                    state=str(item.get("state") or "booted"),
                    appium_udid=udid,
                    bundle_id=DEFAULT_IOS_BUNDLE_ID,
                )
            )
        else:
            devices.append(_physical_ios_device(item, host))
    if probe_remote:
        _probe_discovered_frida_hosts(devices)
    return devices


def discover_ios_simulators() -> list[Device]:
    return [d for d in discover_ios_targets(probe_remote=False) if d.kind == "simulator"]


def probe_remote_frida(device: Device) -> Device:
    if not device.frida_host:
        return device
    ws_state = _probe_frida_websocket(device.frida_host, timeout=2.0)
    if ws_state == "closed":
        device.state = "offline (port closed)"
        return device
    if ws_state == "unresponsive":
        device.state = "unresponsive (timeout)"
        return device
    try:
        import frida

        host_addr = device.frida_host

        def query() -> tuple[dict[str, Any], list[str]]:
            remote = frida.get_device_manager().add_remote_device(host_addr)
            return remote.query_system_parameters(), [p.name for p in remote.enumerate_processes()]

        params, procs = _run_frida_with_timeout(FRIDA_PROBE_TIMEOUT, query, remote_address=host_addr)
        os_info = params.get("os", {})
        device.os_version = device.os_version or str(os_info.get("version", ""))
        device.arch = device.arch or str(params.get("arch", ""))
        device.name = device.name or str(params.get("name", ""))
        target = device.frida_target or "Gadget"
        device.state = f"ready ({target})" if target in procs else f"connected ({', '.join(procs) or 'no process'})"
    except TimeoutError:
        device.state = "unresponsive (timeout)"
    except Exception as err:
        device.state = f"frida error: {type(err).__name__}"
    return device


def discover_devices(
    platform: str | None = None,
    probe_remote: bool = True,
    appium: str | None = None,
) -> list[Device]:
    discovered: list[Device] = []
    if platform in (None, "android"):
        discovered.extend(discover_android_devices())
    if platform in (None, "ios"):
        discovered.extend(discover_ios_targets(appium=appium, probe_remote=probe_remote))
    return discovered


def target_apps(platform: str = "android") -> list[str]:
    directory = ANDROID_TARGET_APPS_DIR if platform == "android" else IOS_TARGET_APPS_DIR
    marker = "MastgTest.kt" if platform == "android" else "MastgTest.swift"
    return sorted(path.name for path in directory.iterdir() if path.is_dir() and (path / marker).is_file())


def package_id(app: str) -> str:
    return f"{app.replace('-', '_')}.frooky.target.app"
