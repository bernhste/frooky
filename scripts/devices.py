#!/usr/bin/env python3
"""Unified CLI for device discovery, Android setup, target-app installation/deletion, and testing."""

from __future__ import annotations

import argparse
import subprocess
import sys

from device_lib._appium import appium_restart_app
from device_lib._device import DEFAULT_ANDROID_PACKAGE_ID, DEFAULT_IOS_BUNDLE_ID, ROOT, Device
from device_lib._device_apps import cmd_delete, cmd_install, ios_build_hint
from device_lib._device_config import DeviceConfigError, load_device_config
from device_lib._device_selection import add_common_args, add_selection_args, apply_adb_host, merge_configured, ready_appium_url, ready_appium_urls, select_devices, split_unreachable
from device_lib._device_tests import cmd_test_agent, cmd_test_integration
from device_lib._devices import discover_devices, probe_configured_devices
from device_lib._ios_host_discovery import GADGET_DEFAULT_PORT


def cmd_list(args: argparse.Namespace) -> int:
    apply_adb_host(args.adb_host)
    configured = [d for d in load_device_config() if args.platform in (None, d.platform)]
    discovered = discover_devices(platform=args.platform, probe_remote=True, appium=args.appium)
    devices = merge_configured(discovered, probe_configured_devices(configured))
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
        print("  ".join(val.ljust(width) for val, width in zip(row, widths, strict=True)).rstrip())
    return 0


def _prepare_ios_device(args: argparse.Namespace, device: Device) -> str:
    appium_url = ready_appium_url(args, device)
    if args.team_id:
        device.team_id = args.team_id
    if device.kind == "device" and not device.team_id and not device.configured:
        raise RuntimeError("no Apple Development Team ID detected (sign in under Xcode -> Settings -> Accounts on macOS or pass --team-id <TEAM_ID>)")
    if device.frida_mode != "gadget":
        return "local iOS Simulator ready (Appium + xcuitest verified)"
    if not device.frida_host:
        raise RuntimeError(f"no Frida Gadget address available (plug in via USB or pass --frida-host <ip>:{GADGET_DEFAULT_PORT})")
    bundle_id = args.bundle_id or device.bundle_id or DEFAULT_IOS_BUNDLE_ID
    try:
        appium_restart_app(appium_url, device, bundle_id)
    except RuntimeError as err:
        ios_platform = "simulator" if device.kind == "simulator" else "device"
        raise RuntimeError(f"{err} (if {bundle_id} is not installed yet, run on macOS: `{ios_build_hint(device, ios_platform)} && uv run scripts/devices.py install -d {device.id}`)") from err
    return f"WebDriverAgent + {bundle_id} ready (Gadget at {device.frida_host})"


def cmd_prepare(args: argparse.Namespace) -> int:
    apply_adb_host(args.adb_host)
    selected = select_devices(args, default_all=True, probe_remote=False)
    if not selected:
        sys.exit("No target device found (check `adb devices` or connected iOS devices)")
    selected, unreachable = split_unreachable(selected)
    android_by_server: dict[str | None, list[Device]] = {}
    for device in selected:
        if device.platform == "android":
            android_by_server.setdefault(device.adb_server, []).append(device)
    ios_devices = [d for d in selected if d.platform == "ios"]

    ok_all = not unreachable
    for server, devices in android_by_server.items():
        if server:
            print(f"adb server {server}: {', '.join(f'{d.id} ({d.serial})' for d in devices)}", flush=True)
        cmd = [sys.executable, "-m", "device_lib._prepare_android"]
        for device in devices:
            cmd += ["-s", device.serial]
        if args.frida_version:
            cmd += ["--frida-version", args.frida_version]
        if subprocess.run(cmd, env=devices[0].env(), cwd=ROOT / "scripts").returncode != 0:
            ok_all = False

    for device in ios_devices:
        try:
            print(f"ok    {device.id}: {_prepare_ios_device(args, device)}", flush=True)
        except RuntimeError as err:
            print(f"FAIL  {device.id}: {err}", file=sys.stderr, flush=True)
            ok_all = False
    return 0 if ok_all else 1


def cmd_restart(args: argparse.Namespace) -> int:
    apply_adb_host(args.adb_host)
    selected = select_devices(args, default_all=False, probe_remote=False)
    if not selected:
        sys.exit("No matching device found (run `uv run scripts/devices.py list`)")
    appium_urls, problems = ready_appium_urls(args, selected)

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


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)

    p_list = sub.add_parser("list", help="List discovered Android and iOS devices")
    add_common_args(p_list)
    p_list.add_argument("--platform", choices=("android", "ios"), help="Limit to one platform")

    p_prep = sub.add_parser("prepare", help="Prepare Android devices (root, SELinux, frida-server)")
    add_common_args(p_prep)
    add_selection_args(p_prep)
    p_prep.add_argument("--frida-version", help="frida-server version to install on Android devices")

    p_install = sub.add_parser("install", help="Install built target apps onto selected devices (build first with scripts/target_apps.py)")
    add_common_args(p_install)
    add_selection_args(p_install)
    p_install.add_argument("apps", nargs="*", metavar="app", help="Target apps to install (default: all for selected platform)")
    p_install.add_argument("-f", "--force", action="store_true", help="Reinstall even if the installed Android APK SHA-256 already matches")

    p_delete = sub.add_parser("delete", aliases=["uninstall"], help="Delete (uninstall) target apps from selected devices")
    add_common_args(p_delete)
    add_selection_args(p_delete)
    p_delete.add_argument("apps", nargs="*", metavar="app", help="Target apps to delete (default: all for selected platform)")

    p_restart = sub.add_parser("restart", help="Launch or restart a target app via Appium (and wait for Gadget port if applicable)")
    add_common_args(p_restart)
    add_selection_args(p_restart, allow_all=True)

    p_agent = sub.add_parser("test-agent", aliases=["test-unit"], help="Run TypeScript agent unit tests (frida-test) on selected device(s)")
    add_common_args(p_agent)
    add_selection_args(p_agent, allow_all=True)
    p_agent.add_argument("-g", dest="pattern", help="Regex matching test names (passed to frida-test -g)")
    p_agent.add_argument("--no-restart", action="store_true", help="Do not restart the app via Appium before attaching to a Gadget target")
    p_agent.add_argument("--full", action="store_true", help="Run shared JS suites on every device even in multi-device runs")
    p_agent.add_argument("-j", "--jobs", type=int, default=0, metavar="N", help="Max parallel devices (default: all selected; 1 for sequential)")

    p_int = sub.add_parser("test-integration", help="Run host integration tests (pytest) on selected device(s)")
    add_common_args(p_int)
    add_selection_args(p_int, allow_all=True)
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

    if args.command in ("test-agent", "test-unit"):
        return cmd_test_agent(args, extra)
    if args.command == "test-integration":
        return cmd_test_integration(args, extra)
    commands = {"list": cmd_list, "prepare": cmd_prepare, "install": cmd_install, "delete": cmd_delete, "uninstall": cmd_delete, "restart": cmd_restart}
    return commands[args.command](args)


if __name__ == "__main__":
    raise SystemExit(main())
