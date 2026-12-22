from __future__ import annotations

import argparse
import os
import sys

from device_lib._appium import APPIUM_DEFAULT, APPIUM_DEFAULT_PORT, appium_reachable, appium_server_url, verify_appium_ready
from device_lib._device import ADB_DEFAULT_PORT, DEFAULT_ANDROID_PACKAGE_ID, DEFAULT_IOS_BUNDLE_ID, Device, parse_host_port, wda_url, with_port
from device_lib._device_config import load_device_config
from device_lib._devices import discover_devices, probe_configured_devices
from device_lib._frida_gadget import probe_remote_frida
from device_lib._ios_host_discovery import GADGET_DEFAULT_PORT
from device_lib._wda_bridge import WdaBridge

SHORTHAND_FILTERS: dict[str, tuple[str, str]] = {
    "ios-simulator": ("ios", "simulator"),
    "simulator": ("ios", "simulator"),
    "ios-device": ("ios", "device"),
    "android-emulator": ("android", "emulator"),
    "emulator": ("android", "emulator"),
    "android-device": ("android", "device"),
}


def add_common_args(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--adb-host", metavar="IP[:PORT]", help=f"Remote adb server (default port {ADB_DEFAULT_PORT}; overrides $ADB_SERVER_SOCKET)")
    parser.add_argument("--appium", metavar="IP[:PORT]|URL", help=f"Appium server (default: $APPIUM_URL, else {APPIUM_DEFAULT}:{APPIUM_DEFAULT_PORT}; for entries of frooky-devices.yaml: adb: port {APPIUM_DEFAULT_PORT} of its host, gadget: its WebDriverAgent)")


def add_selection_args(parser: argparse.ArgumentParser, allow_all: bool = False) -> None:
    parser.add_argument("-d", "-s", "--device", dest="devices", action="append", help="Target device ID/serial, or the name of an entry in frooky-devices.yaml (repeatable)")
    parser.add_argument("--platform", choices=("android", "ios"), help="Limit to one platform")
    if allow_all:
        parser.add_argument("-a", "--all", action="store_true", help="Run on every matching device")
    parser.add_argument("--frida-host", metavar="HOST[:PORT]", help="Ad-hoc remote Frida host (e.g. 192.168.86.209:27042 or host.docker.internal:27042)")
    parser.add_argument("--frida-target", help="Process name for --frida-host Gadget targets (default: Gadget)")
    parser.add_argument("--udid", help="Appium UDID for an ad-hoc --frida-host target")
    parser.add_argument("--team-id", help="Apple Development Team ID for Appium WebDriverAgent on physical iOS devices")
    parser.add_argument("--kind", choices=("device", "simulator", "emulator"), help="Device kind for an ad-hoc --frida-host target (default: device)")
    parser.add_argument("--bundle-id", help=f"Target app package/bundle ID (default: {DEFAULT_ANDROID_PACKAGE_ID} on Android, {DEFAULT_IOS_BUNDLE_ID} on iOS)")


def apply_adb_host(adb_host: str | None) -> None:
    if adb_host:
        os.environ["ADB_SERVER_SOCKET"] = f"tcp:{with_port(adb_host, ADB_DEFAULT_PORT)}"


def _adb_server_of_run() -> str | None:
    return os.environ.get("ADB_SERVER_SOCKET", "").removeprefix("tcp:") or None


def _override_configured(device: Device, args: argparse.Namespace) -> Device:
    adb_host = getattr(args, "adb_host", None)
    if adb_host and device.adb_server:
        device.adb_server = with_port(adb_host, ADB_DEFAULT_PORT)
    if args.frida_host:
        if device.frida_mode != "gadget":
            sys.exit(f"--frida-host only applies to a gadget entry, and {device.id} is an adb entry")
        device.frida_host = with_port(args.frida_host, GADGET_DEFAULT_PORT)
    for option, attribute in (("frida_target", "frida_target"), ("udid", "appium_udid"), ("team_id", "team_id"), ("kind", "kind"), ("bundle_id", "bundle_id")):
        if value := getattr(args, option, None):
            setattr(device, attribute, value)
    return device


def merge_configured(discovered: list[Device], configured: list[Device]) -> list[Device]:
    serials = {(d.adb_server, d.serial) for d in configured if d.adb_server}
    gadgets = {d.frida_host for d in configured if d.frida_host}
    server = _adb_server_of_run()
    return [d for d in discovered if (server, d.serial) not in serials and (d.frida_host is None or d.frida_host not in gadgets)] + configured


def _ad_hoc_device(args: argparse.Namespace, probe_remote: bool) -> Device:
    plat = args.platform or "ios"
    kind = args.kind or "device"
    host = with_port(args.frida_host, GADGET_DEFAULT_PORT)
    udid = args.udid
    team_id = getattr(args, "team_id", None)
    os_version = ""
    sdk_version = ""
    if plat == "ios":
        candidates = [d for d in discover_devices(platform="ios", probe_remote=False, appium=getattr(args, "appium", None)) if d.kind == kind]
        match_cand = next((c for c in candidates if udid and c.appium_udid == udid), candidates[0] if len(candidates) == 1 else None)
        if match_cand is not None:
            udid = udid or match_cand.appium_udid
            team_id = team_id or match_cand.team_id
            os_version = match_cand.os_version
            sdk_version = match_cand.sdk_version
    dev = Device(
        id=udid or host,
        platform=plat,
        kind=kind,
        frida_mode="gadget",
        frida_host=host,
        frida_target=args.frida_target or "Gadget",
        os_version=os_version,
        appium_udid=udid,
        team_id=team_id,
        sdk_version=sdk_version,
        bundle_id=args.bundle_id or (DEFAULT_IOS_BUNDLE_ID if plat == "ios" else None),
    )
    return probe_remote_frida(dev) if probe_remote else dev


def _select_configured(args: argparse.Namespace, named: dict[str, Device], requested: list[str], probe_remote: bool) -> None:
    if args.frida_host and len(requested) > 1:
        sys.exit("--frida-host needs a single -d <name>")
    wrong_platform = [f"{d.id} is {d.platform}" for d in named.values() if args.platform not in (None, d.platform)]
    if wrong_platform:
        sys.exit(f"--platform {args.platform} excludes the selected device: {', '.join(wrong_platform)}")
    probe_configured_devices([_override_configured(d, args) for d in named.values()], probe_remote)


def _find_requested(request: str, discovered: list[Device], named: dict[str, Device]) -> Device | None:
    # A serial or shorthand only means a discovered device: an entry can have the serial of a local one.
    by_id = {d.id: d for d in discovered} | named
    match = by_id.get(request) or next((d for d in discovered if request in (d.appium_udid, d.frida_host)), None)
    if match or not (shorthand := SHORTHAND_FILTERS.get(request.lower())):
        return match
    matches = [d for d in discovered if (d.platform, d.kind) == shorthand]
    if len(matches) > 1:
        sys.exit(f"Ambiguous device shorthand '{request}'; pass -d <id> ({', '.join(d.id for d in matches)})")
    return matches[0] if matches else None


def _select_requested(requested: list[str], discovered: list[Device], named: dict[str, Device], configured: list[Device]) -> list[Device]:
    found = {request: _find_requested(request, discovered, named) for request in requested}
    if missing := [request for request, device in found.items() if device is None]:
        available = ", ".join(d.id for d in [*discovered, *configured]) or "none"
        sys.exit(f"Unknown device(s): {', '.join(missing)} (available: {available})")
    return list({device.id: device for device in found.values() if device}.values())


def select_devices(args: argparse.Namespace, *, default_all: bool, probe_remote: bool = True) -> list[Device]:
    configured = load_device_config()
    requested = list(dict.fromkeys(args.devices or []))
    named = {d.id: d for d in configured if d.id in requested}

    if args.frida_host and not named:
        return [_ad_hoc_device(args, probe_remote)]
    if named:
        _select_configured(args, named, requested, probe_remote)
        if len(named) == len(requested):
            return [named[name] for name in requested]

    discovered = discover_devices(platform=args.platform, probe_remote=probe_remote, appium=getattr(args, "appium", None))
    if requested:
        return _select_requested(requested, discovered, named, configured)

    all_devices = merge_configured(discovered, probe_configured_devices([d for d in configured if args.platform in (None, d.platform)], probe_remote))
    if getattr(args, "all", False) or default_all:
        return all_devices

    if env_serial := os.environ.get("ANDROID_SERIAL"):
        match = next((d for d in all_devices if d.id == env_serial), None)
        if match:
            return [match]

    if len(all_devices) > 1:
        listing = "\n".join(f"  {d.id:<20} {d.platform:<8} {d.kind:<10} {d.frida_address_label()}" for d in all_devices)
        sys.exit(f"Several devices available; pass -d <id>, --platform <android|ios>, or -a for all:\n{listing}")
    return all_devices


def check_reachable(device: Device) -> None:
    if device.configured and device.adb_server and device.state != "ready":
        raise RuntimeError(f"not reachable: {device.state}")


def split_unreachable(devices: list[Device]) -> tuple[list[Device], list[Device]]:
    reachable: list[Device] = []
    unreachable: list[Device] = []
    for device in devices:
        try:
            check_reachable(device)
            reachable.append(device)
        except RuntimeError as err:
            print(f"FAIL  {device.id}: {err}", file=sys.stderr, flush=True)
            unreachable.append(device)
    return reachable, unreachable


def ready_appium_url(args: argparse.Namespace, device: Device) -> str:
    if not device.configured:
        url = appium_server_url(args.appium)
        verify_appium_ready(url, [device.platform], appium=args.appium)
        return url
    # $APPIUM_URL is for the local devices, and a local device can have the serial of a remote one.
    if args.appium:
        url = appium_server_url(args.appium)
    elif device.adb_server:
        url = f"http://{parse_host_port(device.adb_server)[0]}:{APPIUM_DEFAULT_PORT}"
    else:
        agent_url = wda_url(device.frida_host or "")
        if not appium_reachable(agent_url):
            raise RuntimeError(f"WebDriverAgent not reachable at {agent_url} (start it on the device; test-agent --no-restart works without it if the app is open)")
        return WdaBridge(agent_url).url
    if not appium_reachable(url):
        raise RuntimeError(f"Appium not reachable at {url} (run `.devcontainer/host-services.sh restart --lan` on that machine, or pass --appium <ip>[:<port>])")
    return url


def ready_appium_urls(args: argparse.Namespace, devices: list[Device]) -> tuple[dict[str, str], dict[str, str]]:
    """Returns the Appium URL of each device and the problems of entries whose Appium isn't ready; exits if that of a local device isn't."""
    urls: dict[str, str] = {}
    problems: dict[str, str] = {}
    for device in devices:
        try:
            check_reachable(device)
            urls[device.id] = ready_appium_url(args, device)
        except RuntimeError as err:
            if not device.configured:
                sys.exit(str(err))
            problems[device.id] = str(err)
    return urls, problems
