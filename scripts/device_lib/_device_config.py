from __future__ import annotations

import re
from pathlib import Path

from device_lib._device import ADB_DEFAULT_PORT, DEFAULT_IOS_BUNDLE_ID, ROOT, Device, android_device, with_port
from device_lib._ios_host_discovery import GADGET_DEFAULT_PORT

DEVICE_CONFIG_PATH = ROOT / "frooky-devices.yaml"
DEVICE_CONFIG_KEYS: dict[str, type] = {"gadget": str, "simulator": bool, "adb": str, "serial": str}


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
    return android_device(name, serial, adb_server=_config_address(where, "adb", entry["adb"], ADB_DEFAULT_PORT), configured=True)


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
