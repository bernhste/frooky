#!/usr/bin/env python3
"""Unified CLI for device discovery, Android setup, target-app installation/deletion, and testing."""

from __future__ import annotations

import argparse
import hashlib
import os
import subprocess
import sys
import threading
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

from _devices import (
    ADB_DEFAULT_PORT,
    ADB_TIMEOUT,
    ANDROID_TARGET_APPS_DIR,
    APPIUM_DEFAULT,
    APPIUM_DEFAULT_PORT,
    DEFAULT_ANDROID_PACKAGE_ID,
    DEFAULT_IOS_BUNDLE_ID,
    GADGET_DEFAULT_PORT,
    IOS_TARGET_APPS_DIR,
    ROOT,
    Device,
    DeviceConfigError,
    appium_reachable,
    appium_restart_app,
    appium_server_url,
    discover_devices,
    frida_gadget_bundle_id,
    ios_wda_platform_version,
    load_device_config,
    package_id,
    parse_host_port,
    probe_configured_devices,
    probe_remote_frida,
    target_apps,
    verify_appium_ready,
    wda_url,
    with_port,
)
from _wda_bridge import WdaBridge

AGENT_DIR = ROOT / "frooky" / "agent"
INTEGRATION_TESTS_DIR = ROOT / "tests" / "host" / "integration"
INSTALL_TIMEOUT = 300
APPIUM_BASE_SYSTEM_PORT = 8210
NATIVE_AGENT_TEST_PATHS = ["./src/gum", "./src/native"]
ANDROID_ONLY_TEST_PATHS = ["./src/android", *NATIVE_AGENT_TEST_PATHS]
IOS_ONLY_TEST_PATHS = ["./src/ios", *NATIVE_AGENT_TEST_PATHS]
ANDROID_AGENT_TEST_PATHS = ["./src/android", "./src/shared", *NATIVE_AGENT_TEST_PATHS, "./src/FrookyAgent.test.ts"]
IOS_AGENT_TEST_PATHS = ["./src/ios", "./src/shared", *NATIVE_AGENT_TEST_PATHS, "./src/FrookyAgent.test.ts"]
FRIDA_TEST_VALUE_FLAGS = {
    "-D",
    "--device",
    "-H",
    "--host",
    "--certificate",
    "--origin",
    "--token",
    "--keepalive-interval",
    "--device-option",
    "-f",
    "--file",
    "-n",
    "--attach-name",
    "-N",
    "--attach-identifier",
    "-p",
    "--attach-pid",
    "--stdio",
    "--env",
    "--aux",
    "--realm",
    "--exceptor",
    "--linker-notifier-offset",
    "--runtime",
    "-o",
    "--out",
    "-g",
    "--test-name-pattern",
    "--reporter",
    "-t",
    "--timeout",
    "-d",
    "--delay",
}


SHORTHAND_FILTERS: dict[str, tuple[str, str]] = {
    "ios-simulator": ("ios", "simulator"),
    "simulator": ("ios", "simulator"),
    "ios-device": ("ios", "device"),
    "android-emulator": ("android", "emulator"),
    "emulator": ("android", "emulator"),
    "android-device": ("android", "device"),
}


def _add_common_args(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--adb-host", metavar="IP[:PORT]", help=f"Remote adb server (default port {ADB_DEFAULT_PORT}; overrides $ADB_SERVER_SOCKET)")
    parser.add_argument("--appium", metavar="IP[:PORT]|URL", help=f"Appium server (default: $APPIUM_URL, else {APPIUM_DEFAULT}:{APPIUM_DEFAULT_PORT}; for entries of frooky-devices.yaml: adb: port {APPIUM_DEFAULT_PORT} of its host, gadget: its WebDriverAgent)")


def _add_selection_args(parser: argparse.ArgumentParser, allow_all: bool = False) -> None:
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


def _apply_adb_host(adb_host: str | None) -> None:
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


def _merge_configured(discovered: list[Device], configured: list[Device]) -> list[Device]:
    serials = {(d.adb_server, d.serial) for d in configured if d.adb_server}
    gadgets = {d.frida_host for d in configured if d.frida_host}
    server = _adb_server_of_run()
    return [d for d in discovered if (server, d.serial) not in serials and (d.frida_host is None or d.frida_host not in gadgets)] + configured


def _select_devices(args: argparse.Namespace, *, default_all: bool, probe_remote: bool = True) -> list[Device]:
    configured = load_device_config()
    requested = list(dict.fromkeys(args.devices or []))
    named = {d.id: d for d in configured if d.id in requested}

    if getattr(args, "frida_host", None) and not named:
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
        return [probe_remote_frida(dev) if probe_remote else dev]

    if named:
        if args.frida_host and len(requested) > 1:
            sys.exit("--frida-host needs a single -d <name>")
        wrong_platform = [f"{d.id} is {d.platform}" for d in named.values() if args.platform not in (None, d.platform)]
        if wrong_platform:
            sys.exit(f"--platform {args.platform} excludes the selected device: {', '.join(wrong_platform)}")
        probe_configured_devices([_override_configured(d, args) for d in named.values()], probe_remote)
        if len(named) == len(requested):
            return [named[name] for name in requested]

    discovered = discover_devices(
        platform=args.platform,
        probe_remote=probe_remote,
        appium=getattr(args, "appium", None),
    )
    if requested:
        # A serial or shorthand only means a discovered device: an entry can have the serial of a local one.
        by_id = {d.id: d for d in discovered} | named
        selected: list[Device] = []
        missing: list[str] = []
        for req in requested:
            match = by_id.get(req) or next((d for d in discovered if d.appium_udid == req or d.frida_host == req), None)
            if match is None and (shorthand := SHORTHAND_FILTERS.get(req.lower())):
                matches = [d for d in discovered if (d.platform, d.kind) == shorthand]
                if len(matches) > 1:
                    sys.exit(f"Ambiguous device shorthand '{req}'; pass -d <id> ({', '.join(d.id for d in matches)})")
                if len(matches) == 1:
                    match = matches[0]
            if match is not None:
                if all(existing.id != match.id for existing in selected):
                    selected.append(match)
            else:
                missing.append(req)
        if missing:
            available = ", ".join([*(d.id for d in discovered), *(d.id for d in configured)]) or "none"
            sys.exit(f"Unknown device(s): {', '.join(missing)} (available: {available})")
        return selected

    all_devices = _merge_configured(discovered, probe_configured_devices([d for d in configured if args.platform in (None, d.platform)], probe_remote))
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


def _check_reachable(device: Device) -> None:
    if device.configured and device.adb_server and device.state != "ready":
        raise RuntimeError(f"not reachable: {device.state}")


def _split_unreachable(devices: list[Device]) -> tuple[list[Device], list[Device]]:
    reachable: list[Device] = []
    unreachable: list[Device] = []
    for device in devices:
        try:
            _check_reachable(device)
            reachable.append(device)
        except RuntimeError as err:
            print(f"FAIL  {device.id}: {err}", file=sys.stderr, flush=True)
            unreachable.append(device)
    return reachable, unreachable


def _ready_appium_url(args: argparse.Namespace, device: Device) -> str:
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


def _ready_appium_urls(args: argparse.Namespace, devices: list[Device]) -> tuple[dict[str, str], dict[str, str]]:
    """Returns the Appium URL of each device and the problems of entries whose Appium isn't ready; exits if that of a local device isn't."""
    urls: dict[str, str] = {}
    problems: dict[str, str] = {}
    for device in devices:
        try:
            _check_reachable(device)
            urls[device.id] = _ready_appium_url(args, device)
        except RuntimeError as err:
            if not device.configured:
                sys.exit(str(err))
            problems[device.id] = str(err)
    return urls, problems


def cmd_list(args: argparse.Namespace) -> int:
    _apply_adb_host(args.adb_host)
    configured = [d for d in load_device_config() if args.platform in (None, d.platform)]
    discovered = discover_devices(platform=args.platform, probe_remote=True, appium=args.appium)
    devices = _merge_configured(discovered, probe_configured_devices(configured))
    if not devices:
        print("No devices found.")
        return 1

    header = ["ID", "PLATFORM", "KIND", "STATE", "OS", "ARCH", "FRIDA", "MODEL"]
    rows = [
        [
            d.id,
            d.platform,
            d.kind,
            d.state,
            f"{d.os_version} (API {d.api_level})" if d.platform == "android" and d.api_level else d.os_version,
            d.arch,
            f"{d.frida_mode}:{d.frida_address_label()}",
            d.name,
        ]
        for d in devices
    ]
    widths = [max(len(row[i]) for row in [header, *rows]) for i in range(len(header))]
    for row in [header, *rows]:
        print("  ".join(val.ljust(width) for val, width in zip(row, widths)).rstrip())
    return 0


def cmd_prepare(args: argparse.Namespace) -> int:
    _apply_adb_host(args.adb_host)
    selected = _select_devices(args, default_all=True, probe_remote=False)
    if not selected:
        sys.exit("No target device found (check `adb devices` or connected iOS devices)")
    selected, unreachable = _split_unreachable(selected)
    android_by_server: dict[str | None, list[Device]] = {}
    for device in selected:
        if device.platform == "android":
            android_by_server.setdefault(device.adb_server, []).append(device)
    ios_devices = [d for d in selected if d.platform == "ios"]

    ok_all = not unreachable
    for server, devices in android_by_server.items():
        if server:
            print(f"adb server {server}: {', '.join(f'{d.id} ({d.serial})' for d in devices)}", flush=True)
        cmd = [sys.executable, str(ROOT / "scripts" / "prepare_android_devices.py")]
        for device in devices:
            cmd += ["-s", device.serial]
        if args.frida_version:
            cmd += ["--frida-version", args.frida_version]
        if subprocess.run(cmd, env=devices[0].env()).returncode != 0:
            ok_all = False

    if ios_devices:
        for dev in ios_devices:
            try:
                appium_url = _ready_appium_url(args, dev)
            except RuntimeError as err:
                print(f"FAIL  {dev.id}: {err}", file=sys.stderr, flush=True)
                ok_all = False
                continue
            if args.team_id:
                dev.team_id = args.team_id
            if dev.kind == "device" and not dev.team_id and not dev.configured:
                print(
                    f"FAIL  {dev.id}: no Apple Development Team ID detected (sign in under Xcode -> Settings -> Accounts on macOS or pass --team-id <TEAM_ID>)",
                    file=sys.stderr,
                    flush=True,
                )
                ok_all = False
                continue
            if dev.frida_mode == "gadget":
                if not dev.frida_host:
                    print(
                        f"FAIL  {dev.id}: no Frida Gadget address available (plug in via USB or pass --frida-host <ip>:27042)",
                        file=sys.stderr,
                        flush=True,
                    )
                    ok_all = False
                    continue
                bundle_id = args.bundle_id or dev.bundle_id or DEFAULT_IOS_BUNDLE_ID
                try:
                    appium_restart_app(appium_url, dev, bundle_id)
                    print(f"ok    {dev.id}: WebDriverAgent + {bundle_id} ready (Gadget at {dev.frida_host})", flush=True)
                except RuntimeError as err:
                    ios_plat = "simulator" if dev.kind == "simulator" else "device"
                    hint = f" (if {bundle_id} is not installed yet, run on macOS: `{_ios_build_hint(dev, ios_plat)} && uv run scripts/devices.py install -d {dev.id}`)"
                    print(f"FAIL  {dev.id}: {err}{hint}", file=sys.stderr, flush=True)
                    ok_all = False
            else:
                print(f"ok    {dev.id}: local iOS Simulator ready (Appium + xcuitest verified)", flush=True)
    return 0 if ok_all else 1


def _adb(device: Device, *args: str, timeout: int = ADB_TIMEOUT) -> subprocess.CompletedProcess[str]:
    return subprocess.run(["adb", "-s", device.serial, *args], capture_output=True, text=True, timeout=timeout, env=device.env())


def _android_installed_apk_path(device: Device, app: str) -> str | None:
    paths = _adb(device, "shell", "pm", "path", package_id(app)).stdout.split()
    return next((p.removeprefix("package:") for p in paths if p.endswith("/base.apk")), None)


def _android_installed_hash(device: Device, app: str) -> str | None:
    base = _android_installed_apk_path(device, app)
    if base is None:
        return None
    output = _adb(device, "shell", "sha256sum", base).stdout
    return output.split()[0] if output else ""


def _report(text: str) -> None:
    # One write, so that lines of devices that run in parallel don't mix.
    sys.stdout.write(text + "\n")
    sys.stdout.flush()


def _install_android_app(device: Device, app: str, apk_path: Path, apk_hash: str, *, force: bool = False) -> bool:
    current = _android_installed_hash(device, app)
    if not force and current == apk_hash:
        _report(f"  ok    {device.id}: {app} up to date")
        return True
    if current is not None:
        _adb(device, "uninstall", package_id(app), timeout=INSTALL_TIMEOUT)
    result = _adb(device, "install", "-r", str(apk_path), timeout=INSTALL_TIMEOUT)
    if result.returncode != 0 or _android_installed_hash(device, app) != apk_hash:
        _report(f"  FAIL  {device.id}: {app}: install failed\n{(result.stdout + result.stderr).strip()}")
        return False
    _report(f"  ok    {device.id}: {app} {'updated' if current is not None else 'installed'}")
    return True


def _install_android_apps(device: Device, apks: dict[str, tuple[Path, str]], *, force: bool) -> bool:
    try:
        return all(_install_android_app(device, app, apk_path, apk_hash, force=force) for app, (apk_path, apk_hash) in apks.items())
    except subprocess.TimeoutExpired as err:
        _report(f"  FAIL  {device.id}: adb timed out after {err.timeout:.0f} s")
        return False


def _delete_android_app(device: Device, app: str) -> bool:
    if _android_installed_apk_path(device, app) is None:
        print(f"  ok    {app} not installed", flush=True)
        return True
    result = _adb(device, "uninstall", package_id(app), timeout=INSTALL_TIMEOUT)
    if result.returncode != 0:
        print(f"  FAIL  {app}: delete failed\n{(result.stdout + result.stderr).strip()}", flush=True)
        return False
    print(f"  ok    {app} deleted", flush=True)
    return True


def _make_ios(target: str, app: str, make_vars: list[str], capture: bool = False) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["make", target, f"TARGET_APP={app}", *make_vars],
        cwd=IOS_TARGET_APPS_DIR,
        capture_output=capture,
        text=True,
        timeout=INSTALL_TIMEOUT,
    )


def _ios_artifact_path(app: str, ios_platform: str) -> Path:
    dist = IOS_TARGET_APPS_DIR / "dist" / "device" if ios_platform == "device" else IOS_TARGET_APPS_DIR / "dist"
    return dist / f"{app}.app"


def _ios_build_hint(device: Device, ios_platform: str) -> str:
    cmd = "uv run scripts/target_apps.py build -p ios"
    if ios_platform == "device":
        cmd += " --sdk device --gadget --gum-graft"
    elif device.frida_mode == "gadget":
        cmd += " --gadget"
    return cmd


def _ios_target_udid(device: Device, ios_platform: str) -> str:
    if ios_platform == "simulator":
        return device.appium_udid or (device.id if ":" not in device.id else "booted")
    return device.appium_udid or ""


def _display_path(path: Path) -> Path:
    return path.relative_to(ROOT) if path.is_relative_to(ROOT) else path


def _install_ios_devices(devices: list[Device], apps: list[str]) -> dict[str, bool]:
    for device in devices:
        ios_platform = "simulator" if device.kind == "simulator" else "device"
        for app in apps:
            art = _ios_artifact_path(app, ios_platform)
            if not art.is_dir():
                sys.exit(f"Built app bundle not found: {_display_path(art)} (build first with: `{_ios_build_hint(device, ios_platform)}`)")

    installed_targets: dict[tuple[str, str], bool] = {}
    results: dict[str, bool] = {}
    for device in devices:
        ios_platform = "simulator" if device.kind == "simulator" else "device"
        target_udid = _ios_target_udid(device, ios_platform)
        install_key = (ios_platform, target_udid)
        if install_key in installed_targets:
            results[device.id] = installed_targets[install_key]
            continue

        print(f"===== {device.id} =====", flush=True)
        install_vars = [f"PLATFORM={ios_platform}"]
        if ios_platform == "simulator":
            install_vars.append(f"SIM_UDID={target_udid}")
        elif target_udid:
            install_vars.append(f"DEVICE_UDID={target_udid}")

        dev_ok = True
        for app in apps:
            res = _make_ios("install", app, install_vars, capture=True)
            if res.returncode != 0:
                print(f"  FAIL  {app}: install failed\n{(res.stdout + res.stderr).strip()}", flush=True)
                dev_ok = False
            else:
                print(f"  ok    {app} installed", flush=True)
        installed_targets[install_key] = dev_ok
        results[device.id] = dev_ok
    return results


def _delete_ios_app_on_simulator(sim_udid: str, app: str) -> bool:
    bundle_id = package_id(app)
    check = subprocess.run(["xcrun", "simctl", "get_app_container", sim_udid, bundle_id], capture_output=True, text=True, timeout=ADB_TIMEOUT)
    if check.returncode != 0:
        print(f"  ok    {app} not installed", flush=True)
        return True
    subprocess.run(["xcrun", "simctl", "terminate", sim_udid, bundle_id], capture_output=True, text=True, timeout=ADB_TIMEOUT)
    res = subprocess.run(["xcrun", "simctl", "uninstall", sim_udid, bundle_id], capture_output=True, text=True, timeout=INSTALL_TIMEOUT)
    if res.returncode != 0:
        print(f"  FAIL  {app}: delete failed\n{(res.stdout + res.stderr).strip()}", flush=True)
        return False
    print(f"  ok    {app} deleted", flush=True)
    return True


def _delete_ios_devices(devices: list[Device], apps: list[str]) -> dict[str, bool]:
    handled_targets: dict[tuple[str, str], bool] = {}
    results: dict[str, bool] = {}
    for device in devices:
        ios_platform = "simulator" if device.kind == "simulator" else "device"
        target_udid = _ios_target_udid(device, ios_platform)
        key = (ios_platform, target_udid)
        if key in handled_targets:
            results[device.id] = handled_targets[key]
            continue

        print(f"===== {device.id} =====", flush=True)
        dev_ok = True
        for app in apps:
            if ios_platform == "simulator":
                if not _delete_ios_app_on_simulator(target_udid, app):
                    dev_ok = False
            else:
                uninstall_vars = ["PLATFORM=device"] + ([f"DEVICE_UDID={target_udid}"] if target_udid else [])
                res = _make_ios("uninstall", app, uninstall_vars, capture=True)
                combined = (res.stdout + res.stderr).strip()
                if res.returncode == 0:
                    print(f"  ok    {app} deleted", flush=True)
                elif any(marker in combined.lower() for marker in ("not installed", "applicationnotinstalled", "no application")):
                    print(f"  ok    {app} not installed", flush=True)
                else:
                    print(f"  FAIL  {app}: delete failed\n{combined}", flush=True)
                    dev_ok = False
        handled_targets[key] = dev_ok
        results[device.id] = dev_ok
    return results


def _split_app_targets(args: argparse.Namespace, action_verb: str) -> tuple[list[Device], list[Device], list[str], list[str], list[Device]]:
    selected, unreachable = _split_unreachable(_select_devices(args, default_all=True, probe_remote=False))
    android_devices = [d for d in selected if d.platform == "android" and d.state == "ready"]
    ios_devices: list[Device] = []
    for d in selected:
        if d.platform == "ios":
            if d.configured and not d.appium_udid:
                print(f"Skipping {d.id}: the iOS target apps can't be {action_verb} through a gadget entry. Run `uv run scripts/devices.py {args.command} --platform ios` on the Mac the device is attached to.")
            elif sys.platform == "darwin":
                ios_devices.append(d)
            else:
                print(f"Skipping {d.id}: iOS target apps must be {action_verb} on macOS (`uv run scripts/devices.py {args.command} --platform ios`).")

    if not android_devices and not ios_devices:
        if unreachable:
            sys.exit(1)
        sys.exit("No target device available (check `adb devices` or run on macOS for iOS)")

    android_all = target_apps("android") if android_devices else []
    ios_all = target_apps("ios") if ios_devices else []
    known = set(android_all) | set(ios_all)
    unknown = [app for app in args.apps if app not in known]
    if unknown:
        sys.exit(f"Unknown target app(s): {', '.join(unknown)} (available: {', '.join(sorted(known))})")

    android_apps = [a for a in args.apps if a in android_all] if args.apps else android_all
    ios_apps = [a for a in args.apps if a in ios_all] if args.apps else ios_all
    return android_devices, ios_devices, android_apps, ios_apps, unreachable


def cmd_install(args: argparse.Namespace) -> int:
    _apply_adb_host(args.adb_host)
    android_devices, ios_devices, android_apps, ios_apps, unreachable = _split_app_targets(args, "installed")

    results: dict[str, bool] = {device.id: False for device in unreachable}
    if android_devices and android_apps:
        apks: dict[str, tuple[Path, str]] = {}
        for app in android_apps:
            apk_path = ANDROID_TARGET_APPS_DIR / "dist" / f"{app}.apk"
            if not apk_path.is_file():
                sys.exit(f"Built APK not found: {_display_path(apk_path)} (build first with: `uv run scripts/target_apps.py build -p android`)")
            apks[app] = (apk_path, hashlib.sha256(apk_path.read_bytes()).hexdigest())
        with ThreadPoolExecutor(max_workers=len(android_devices)) as pool:
            installed = pool.map(lambda device: _install_android_apps(device, apks, force=args.force), android_devices)
            results.update(zip((device.id for device in android_devices), installed))

    if ios_devices and ios_apps:
        results.update(_install_ios_devices(ios_devices, ios_apps))

    print("===== Summary =====")
    for dev_id, ok in results.items():
        print(f"{'ready ' if ok else 'FAILED'}  {dev_id}")
    return 0 if all(results.values()) else 1


def cmd_delete(args: argparse.Namespace) -> int:
    _apply_adb_host(args.adb_host)
    android_devices, ios_devices, android_apps, ios_apps, unreachable = _split_app_targets(args, "deleted")

    results: dict[str, bool] = {device.id: False for device in unreachable}
    if android_devices and android_apps:
        for device in android_devices:
            print(f"===== {device.id} =====", flush=True)
            results[device.id] = all(_delete_android_app(device, app) for app in android_apps)

    if ios_devices and ios_apps:
        results.update(_delete_ios_devices(ios_devices, ios_apps))

    print("===== Summary =====")
    for dev_id, ok in results.items():
        print(f"{'clean ' if ok else 'FAILED'}  {dev_id}")
    return 0 if all(results.values()) else 1


def _android_installed_apps(device: Device) -> set[str]:
    try:
        output = _adb(device, "shell", "pm", "list", "packages").stdout
    except (OSError, subprocess.SubprocessError):
        return set()
    return {line.strip().removeprefix("package:") for line in output.splitlines() if line.startswith("package:")}


def _has_frida_test_paths(args: list[str] | None) -> bool:
    items = args or []
    i = 0
    while i < len(items):
        arg = items[i]
        if arg in FRIDA_TEST_VALUE_FLAGS:
            i += 2
            continue
        if not arg.startswith("-"):
            return True
        i += 1
    return False


def _has_shared_report_arg(args: list[str] | None) -> bool:
    for arg in args or []:
        if arg in ("-o", "--out", "--report-log", "--junitxml") or arg.startswith(("--out=", "--report-log=", "--junitxml=")):
            return True
    return False


def _effective_jobs(requested_jobs: int, device_count: int, pass_through_args: list[str] | None) -> int:
    if device_count <= 1:
        return 1
    if requested_jobs <= 0:
        return 1 if _has_shared_report_arg(pass_through_args) else device_count
    return min(requested_jobs, device_count)


def _run_across_devices(
    devices: list[Device],
    jobs: int,
    run_one,
) -> int:
    titles = [device.title() for device in devices]
    if jobs <= 1 or len(devices) == 1:
        results: dict[str, int] = {}
        for index, (device, title) in enumerate(zip(devices, titles)):
            if len(devices) > 1:
                print(f"===== {title} =====", flush=True)
            code, _ = run_one(index, device, title, False)
            results[title] = code
    else:
        print(f"Running across {len(devices)} devices in parallel (jobs={jobs})...", flush=True)
        print_lock = threading.Lock()
        results_by_index: dict[int, int] = {}
        with ThreadPoolExecutor(max_workers=jobs) as pool:
            futures = {pool.submit(run_one, index, device, title, True): (index, title) for index, (device, title) in enumerate(zip(devices, titles))}
            for future in as_completed(futures):
                index, title = futures[future]
                code, output = future.result()
                results_by_index[index] = code
                with print_lock:
                    print(f"===== {title} =====", flush=True)
                    if output:
                        print(output, end="" if output.endswith("\n") else "\n", flush=True)
        results = {titles[index]: results_by_index[index] for index in range(len(devices))}

    if len(results) > 1:
        print("===== Summary =====")
        for title, code in results.items():
            print(f"{'passed' if code == 0 else 'FAILED'}  {title}")
    return 0 if all(code == 0 for code in results.values()) else 1


def _agent_test_command(
    device: Device,
    appium_url: str,
    *,
    pattern: str | None = None,
    report: Path | None = None,
    extra_args: list[str] | None = None,
    restart_gadget: bool = True,
    include_shared: bool = True,
) -> tuple[list[str], dict[str, str], str]:
    env = device.env()
    extra = list(extra_args or [])
    if pattern:
        extra += ["-g", pattern]
    if report:
        extra += ["-o", str(report)]

    has_paths = _has_frida_test_paths(extra_args)
    if device.frida_mode == "gadget":
        if not device.frida_host:
            raise RuntimeError(f"Gadget target {device.id} has no fridaHost configured")
        bundle_id = device.bundle_id or (DEFAULT_IOS_BUNDLE_ID if device.platform == "ios" else DEFAULT_ANDROID_PACKAGE_ID)
        target_name = device.frida_target or "Gadget"
        if restart_gadget:
            appium_restart_app(appium_url, device, bundle_id)
        elif device.platform == "ios":
            actual_id = frida_gadget_bundle_id(device.frida_host, target=target_name)
            if actual_id is None:
                raise RuntimeError(f"Frida Gadget not reachable at {device.frida_host} (open the app on {device.id})")
            if actual_id != bundle_id:
                raise RuntimeError(f"On-device Gadget bundle ID mismatch on {device.id}: expected {bundle_id}, got {actual_id}")
        cmd = ["npx", "frida-test", "-H", device.frida_host, "-n", target_name]
        if has_paths:
            cmd += extra
        elif device.platform == "ios":
            cmd += [*extra, *(IOS_AGENT_TEST_PATHS if include_shared else IOS_ONLY_TEST_PATHS)]
        else:
            cmd += [*extra, *(ANDROID_AGENT_TEST_PATHS if include_shared else ANDROID_ONLY_TEST_PATHS)]
        return cmd, env, f"app {bundle_id} (gadget {device.frida_host})"

    if device.platform == "android":
        frida_id = device.serial
        if device.bundle_id:
            env.setdefault("FRIDA_TEST_APP", device.bundle_id)
        target_pkg = env.get("FRIDA_TEST_APP") or DEFAULT_ANDROID_PACKAGE_ID
        if "FRIDA_TEST_APP" not in env:
            apps = _android_installed_apps(device)
            if apps and target_pkg not in apps:
                raise RuntimeError(f"Target app {target_pkg} is not installed on {device.id} (build and install with: `uv run scripts/target_apps.py build -p android value-passing-java && uv run scripts/devices.py install value-passing-java -d {device.id}`)")
        if has_paths or include_shared:
            npm_script = "frida-test:android" if has_paths else "test:android"
            return ["npm", "run", npm_script, "--", "-D", frida_id, *extra], env, ""
        return ["npm", "run", "frida-test:android", "--", "-D", frida_id, *extra, *ANDROID_ONLY_TEST_PATHS], env, "platform + native suites"

    if device.frida_mode == "local":
        if device.bundle_id:
            env.setdefault("FRIDA_TEST_APP", device.bundle_id)
        if has_paths or include_shared:
            npm_script = "frida-test:ios:simulator" if has_paths else "test:ios:simulator"
            return ["npm", "run", npm_script, "--", *extra], env, "simulator local"
        return ["npm", "run", "frida-test:ios:simulator", "--", *extra, *IOS_ONLY_TEST_PATHS], env, "simulator local, platform + native suites"

    # Jailbroken iOS USB device with frida-server.
    dev_args = ["-D", device.frida_device or device.id]
    if device.bundle_id:
        env.setdefault("FRIDA_TEST_APP", device.bundle_id)
    if has_paths or include_shared:
        npm_script = "frida-test:ios" if has_paths else "test:ios"
        return ["npm", "run", npm_script, "--", *dev_args, *extra], env, ""
    return ["npm", "run", "frida-test:ios", "--", *dev_args, *extra, *IOS_ONLY_TEST_PATHS], env, "platform + native suites"


def cmd_test_agent(args: argparse.Namespace, extra_args: list[str]) -> int:
    _apply_adb_host(args.adb_host)
    selected = _select_devices(args, default_all=False, probe_remote=True)
    if not selected:
        sys.exit("No matching device found (run `uv run scripts/devices.py list`)")

    dedup_shared = len(selected) > 1 and not getattr(args, "full", False) and not _has_frida_test_paths(extra_args)
    jobs = _effective_jobs(getattr(args, "jobs", 0), len(selected), extra_args)

    def run_one(index: int, device: Device, title: str, capture: bool) -> tuple[int, str]:
        include_shared = not dedup_shared or index == 0
        restart_gadget = not args.no_restart
        try:
            _check_reachable(device)
            cmd, env, note = _agent_test_command(
                device,
                _ready_appium_url(args, device) if device.frida_mode == "gadget" and restart_gadget else "",
                pattern=args.pattern,
                extra_args=extra_args,
                restart_gadget=restart_gadget,
                include_shared=include_shared,
            )
        except RuntimeError as err:
            msg = f"ERROR ({title}): {err}\n"
            if not capture:
                sys.stderr.write(msg)
            return 1, msg
        target_app_id = env.get("FRIDA_TEST_APP") or device.bundle_id or (DEFAULT_ANDROID_PACKAGE_ID if device.platform == "android" else DEFAULT_IOS_BUNDLE_ID)
        header = f"Target app: {target_app_id}" + (f" ({note})" if note else "") + "\n"
        if not capture:
            print(header, end="", flush=True)
            return subprocess.run(cmd, cwd=AGENT_DIR, env=env).returncode, ""
        proc = subprocess.run(cmd, cwd=AGENT_DIR, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        return proc.returncode, header + proc.stdout

    return _run_across_devices(selected, jobs, run_one)


def cmd_restart(args: argparse.Namespace) -> int:
    _apply_adb_host(args.adb_host)
    selected = _select_devices(args, default_all=False, probe_remote=False)
    if not selected:
        sys.exit("No matching device found (run `uv run scripts/devices.py list`)")
    appium_urls, problems = _ready_appium_urls(args, selected)

    ok_all = not problems
    for device in selected:
        if device.id in problems:
            print(f"FAIL  {device.id}: {problems[device.id]}", file=sys.stderr, flush=True)
            continue
        if args.team_id:
            device.team_id = args.team_id
        bundle_id = args.bundle_id or device.bundle_id or (DEFAULT_IOS_BUNDLE_ID if device.platform == "ios" else DEFAULT_ANDROID_PACKAGE_ID)
        try:
            appium_restart_app(appium_urls[device.id], device, bundle_id)
            gadget_note = f" (Gadget ready at {device.frida_host})" if device.frida_mode == "gadget" and device.frida_host else ""
            print(f"ok    {device.id}: restarted {bundle_id}{gadget_note}", flush=True)
        except RuntimeError as err:
            print(f"FAIL  {device.id}: {err}", file=sys.stderr, flush=True)
            ok_all = False
    return 0 if ok_all else 1


def _integration_env(device: Device, appium_url: str, *, system_port: int | None = None) -> dict[str, str]:
    drop = {
        "DEVICE_UDID",
        "ANDROID_SERIAL",
        "APPIUM_SYSTEM_PORT",
        "IOS_FRIDA_DEVICE",
        "IOS_FRIDA_HOST",
        "IOS_FRIDA_TARGET",
        "IOS_APP_BUNDLE_ID",
        "IOS_IS_SIMULATOR",
        "IOS_TEAM_ID",
        "IOS_WDA_PLATFORM_VERSION",
        "IOS_WDA_URL",
    }
    env = {k: v for k, v in device.env().items() if k not in drop}
    env["APPIUM_URL"] = appium_url

    if device.platform == "android":
        env["ANDROID_SERIAL"] = device.serial
        if system_port is not None:
            env["APPIUM_SYSTEM_PORT"] = str(system_port)
    else:
        if device.appium_udid:
            env["DEVICE_UDID"] = device.appium_udid
        if device.team_id:
            env["IOS_TEAM_ID"] = device.team_id
        if wda_pv := ios_wda_platform_version(device):
            env["IOS_WDA_PLATFORM_VERSION"] = wda_pv
        if device.frida_mode == "gadget" and device.frida_host:
            env["IOS_FRIDA_HOST"] = device.frida_host
            env["IOS_FRIDA_TARGET"] = device.frida_target or "Gadget"
            # A USB relay has a port of its own on the Mac, where WebDriverAgent's default port is the Simulator's.
            if parse_host_port(device.frida_host)[1] == GADGET_DEFAULT_PORT:
                env["IOS_WDA_URL"] = wda_url(device.frida_host)
        elif device.frida_mode == "server":
            env["IOS_FRIDA_DEVICE"] = device.frida_device or device.id
        if device.bundle_id and device.bundle_id != DEFAULT_IOS_BUNDLE_ID:
            env["IOS_APP_BUNDLE_ID"] = device.bundle_id
        if device.kind == "simulator":
            env["IOS_IS_SIMULATOR"] = "1"
    return env


def _run_pytest_for_device(
    device: Device,
    appium_url: str,
    pytest_args: list[str],
    *,
    system_port: int | None = None,
    capture: bool = False,
) -> tuple[int, str]:
    env = _integration_env(device, appium_url, system_port=system_port)
    default_dir = INTEGRATION_TESTS_DIR / device.platform
    has_path = any(not arg.startswith("-") and Path(arg.split("::")[0]).exists() for arg in pytest_args)
    cmd = [sys.executable, "-P", "-m", "pytest", *([] if has_path else [str(default_dir)]), *pytest_args]
    if not capture:
        return subprocess.run(cmd, env=env).returncode, ""
    proc = subprocess.run(cmd, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    return proc.returncode, proc.stdout


def cmd_test_integration(args: argparse.Namespace, pytest_args: list[str]) -> int:
    _apply_adb_host(args.adb_host)
    selected = _select_devices(args, default_all=False, probe_remote=True)
    if not selected:
        sys.exit("No matching device found (run `uv run scripts/devices.py list`)")
    appium_urls, problems = _ready_appium_urls(args, selected)

    requested_jobs = getattr(args, "jobs", 0)
    android_devices = [d for d in selected if d.platform == "android"]
    adb_servers = {d.adb_server for d in android_devices}
    # Android devices that share an adb server run one after the other unless -j > 1 is explicit.
    serialize_adb = requested_jobs <= 0 and len(android_devices) > len(adb_servers)
    if serialize_adb and len(android_devices) == len(selected) and len(adb_servers) == 1:
        jobs = 1
    else:
        jobs = _effective_jobs(requested_jobs, len(selected), pytest_args)
    android_ports = {device.id: APPIUM_BASE_SYSTEM_PORT + idx for idx, device in enumerate(android_devices)} if len(android_devices) > 1 else {}
    adb_locks = {server: threading.Lock() for server in adb_servers}

    def run_one(_index: int, device: Device, title: str, capture: bool) -> tuple[int, str]:
        if device.id in problems:
            msg = f"ERROR ({title}): {problems[device.id]}\n"
            if not capture:
                sys.stderr.write(msg)
            return 1, msg
        appium_url = appium_urls[device.id]
        port = android_ports.get(device.id)
        if serialize_adb and device.platform == "android":
            with adb_locks[device.adb_server]:
                return _run_pytest_for_device(device, appium_url, pytest_args, system_port=port, capture=capture)
        return _run_pytest_for_device(device, appium_url, pytest_args, system_port=port, capture=capture)

    return _run_across_devices(selected, jobs, run_one)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)

    p_list = sub.add_parser("list", help="List discovered Android and iOS devices")
    _add_common_args(p_list)
    p_list.add_argument("--platform", choices=("android", "ios"), help="Limit to one platform")

    p_prep = sub.add_parser("prepare", help="Prepare Android devices (root, SELinux, frida-server)")
    _add_common_args(p_prep)
    _add_selection_args(p_prep)
    p_prep.add_argument("--frida-version", help="frida-server version to install on Android devices")

    p_install = sub.add_parser("install", help="Install built target apps onto selected devices (build first with scripts/target_apps.py)")
    _add_common_args(p_install)
    _add_selection_args(p_install)
    p_install.add_argument("apps", nargs="*", metavar="app", help="Target apps to install (default: all for selected platform)")
    p_install.add_argument("-f", "--force", action="store_true", help="Reinstall even if the installed Android APK SHA-256 already matches")

    p_delete = sub.add_parser("delete", aliases=["uninstall"], help="Delete (uninstall) target apps from selected devices")
    _add_common_args(p_delete)
    _add_selection_args(p_delete)
    p_delete.add_argument("apps", nargs="*", metavar="app", help="Target apps to delete (default: all for selected platform)")

    p_restart = sub.add_parser("restart", help="Launch or restart a target app via Appium (and wait for Gadget port if applicable)")
    _add_common_args(p_restart)
    _add_selection_args(p_restart, allow_all=True)

    p_agent = sub.add_parser("test-agent", aliases=["test-unit"], help="Run TypeScript agent unit tests (frida-test) on selected device(s)")
    _add_common_args(p_agent)
    _add_selection_args(p_agent, allow_all=True)
    p_agent.add_argument("-g", dest="pattern", help="Regex matching test names (passed to frida-test -g)")
    p_agent.add_argument("--no-restart", action="store_true", help="Do not restart the app via Appium before attaching to a Gadget target")
    p_agent.add_argument("--full", action="store_true", help="Run shared JS suites on every device even in multi-device runs")
    p_agent.add_argument("-j", "--jobs", type=int, default=0, metavar="N", help="Max parallel devices (default: all selected; 1 for sequential)")

    p_int = sub.add_parser("test-integration", help="Run host integration tests (pytest) on selected device(s)")
    _add_common_args(p_int)
    _add_selection_args(p_int, allow_all=True)
    p_int.add_argument("-j", "--jobs", type=int, default=0, metavar="N", help="Max parallel devices (default: all selected; 1 for sequential)")

    return parser


def main() -> int:
    try:
        return _run_command(build_parser())
    except DeviceConfigError as err:
        sys.exit(str(err))


def _run_command(parser: argparse.ArgumentParser) -> int:
    # Pass unknown flags through to pytest or frida-test on test-* subcommands.
    if len(sys.argv) >= 2 and sys.argv[1] in ("test-agent", "test-unit", "test-integration"):
        args, extra = parser.parse_known_args()
        if extra and extra[0] == "--":
            extra = extra[1:]
    else:
        args, extra = parser.parse_args(), []

    if args.command == "list":
        return cmd_list(args)
    if args.command == "prepare":
        return cmd_prepare(args)
    if args.command == "install":
        return cmd_install(args)
    if args.command in ("delete", "uninstall"):
        return cmd_delete(args)
    if args.command == "restart":
        return cmd_restart(args)
    if args.command in ("test-agent", "test-unit"):
        return cmd_test_agent(args, extra)
    if args.command == "test-integration":
        return cmd_test_integration(args, extra)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
