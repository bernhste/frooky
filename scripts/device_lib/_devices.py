from __future__ import annotations

import atexit
import http.client
import json
import plistlib
import re
import shutil
import subprocess
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from typing import Any

from device_lib._appium import appium_reachable, ios_discovery_server_url
from device_lib._device import ADB_TIMEOUT, DEFAULT_IOS_BUNDLE_ID, IOS_TARGET_APPS_DIR, Device, android_device, wda_url
from device_lib._frida_gadget import probe_remote_frida, tcp_reachable
from device_lib._ios_host_discovery import GADGET_DEFAULT_PORT, IOS_DISCOVERY_DEFAULT_PORT, UsbmuxRelayManager, collect_local_ios_devices

ANDROID_PROPS = ("ro.build.version.release", "ro.build.version.sdk", "ro.product.cpu.abi", "ro.product.model")
_LOCAL_USB_RELAY = UsbmuxRelayManager(bind_host="127.0.0.1", base_port=0)
atexit.register(_LOCAL_USB_RELAY.close)
_LOOPBACK_OR_WILDCARD_HOSTS = {"", "127.0.0.1", "localhost", "::1", "0.0.0.0", "::"}


def adb_devices(env: dict[str, str] | None = None) -> list[tuple[str, str]]:
    try:
        output = subprocess.run(["adb", "devices"], capture_output=True, text=True, timeout=ADB_TIMEOUT, env=env).stdout
    except (OSError, subprocess.SubprocessError):
        return []
    return [(parts[0], parts[1]) for parts in (line.split() for line in output.splitlines()[1:]) if len(parts) == 2]


def attached_serials() -> list[str]:
    return [serial for serial, state in adb_devices() if state == "device"]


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
        devices = list(pool.map(lambda entry: _probe_android_device(android_device(entry[0], entry[0]), entry[1]), raw))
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


def probe_configured_devices(devices: list[Device], probe_remote: bool = True) -> list[Device]:
    if not devices:
        return []
    with ThreadPoolExecutor() as pool:
        return list(pool.map(lambda device: _probe_configured_device(device, probe_remote), devices))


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
            port = int(interaction.get("port") or GADGET_DEFAULT_PORT)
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


def _simulator_device(item: dict[str, Any], *, frida_mode: str, frida_host: str | None = None) -> Device:
    udid = str(item.get("udid") or item.get("id") or "")
    return Device(
        id=udid,
        platform="ios",
        kind="simulator",
        frida_mode=frida_mode,
        frida_host=frida_host,
        frida_target="Gadget" if frida_host else None,
        name=str(item.get("name") or "iOS Simulator"),
        os_version=str(item.get("os_version") or ""),
        arch=str(item.get("arch") or ""),
        state=str(item.get("state") or "booted"),
        appium_udid=udid,
        bundle_id=DEFAULT_IOS_BUNDLE_ID,
    )


def _add_gadget_relay_ports(items: list[dict[str, Any]]) -> None:
    phones = [item for item in items if item.get("kind") == "device"]
    if not phones:
        return
    daemon_items = _fetch_remote_ios_devices(f"http://127.0.0.1:{IOS_DISCOVERY_DEFAULT_PORT}", timeout=0.5)
    ports = {str(d["udid"]): d["gadget_relay_port"] for d in daemon_items if d.get("udid") and isinstance(d.get("gadget_relay_port"), int)}
    ports |= _LOCAL_USB_RELAY.sync_devices([str(item["udid"]) for item in phones if item.get("usb") and item.get("udid") not in ports])
    for item in items:
        if port := ports.get(str(item.get("udid") or "")):
            item["gadget_relay_port"] = port


def _ios_devices_of_this_mac(xcrun: str) -> list[Device]:
    items = collect_local_ios_devices(xcrun)
    _add_gadget_relay_ports(items)
    return [_simulator_device(item, frida_mode="local") if item.get("kind") == "simulator" else _physical_ios_device(item, "127.0.0.1") for item in items if item.get("udid")]


def _ios_devices_of_discovery_server(url: str) -> list[Device]:
    host = urllib.parse.urlsplit(url).hostname or "host.docker.internal"
    simulator_gadget = f"{host}:{GADGET_DEFAULT_PORT}"
    return [_simulator_device(item, frida_mode="gadget", frida_host=simulator_gadget) if item.get("kind") == "simulator" else _physical_ios_device(item, host) for item in _fetch_remote_ios_devices(url) if item.get("udid") or item.get("id")]


def discover_ios_targets(*, appium: str | None = None, probe_remote: bool = True) -> list[Device]:
    if xcrun := shutil.which("xcrun"):
        devices = _ios_devices_of_this_mac(xcrun)
    elif url := ios_discovery_server_url(appium):
        devices = _ios_devices_of_discovery_server(url)
    else:
        return []
    if probe_remote:
        _probe_discovered_frida_hosts(devices)
    return devices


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
