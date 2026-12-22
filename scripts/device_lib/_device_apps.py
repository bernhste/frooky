from __future__ import annotations

import argparse
import hashlib
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from device_lib._device import ADB_TIMEOUT, ANDROID_TARGET_APPS_DIR, IOS_TARGET_APPS_DIR, ROOT, Device, package_id, target_apps
from device_lib._device_selection import apply_adb_host, select_devices, split_unreachable

INSTALL_TIMEOUT = 300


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


def android_installed_apps(device: Device) -> set[str]:
    try:
        output = _adb(device, "shell", "pm", "list", "packages").stdout
    except (OSError, subprocess.SubprocessError):
        return set()
    return {line.strip().removeprefix("package:") for line in output.splitlines() if line.startswith("package:")}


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


def ios_build_hint(device: Device, ios_platform: str) -> str:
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
                sys.exit(f"Built app bundle not found: {_display_path(art)} (build first with: `{ios_build_hint(device, ios_platform)}`)")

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
    selected, unreachable = split_unreachable(select_devices(args, default_all=True, probe_remote=False))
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
    apply_adb_host(args.adb_host)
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
            results.update(zip((device.id for device in android_devices), installed, strict=True))

    if ios_devices and ios_apps:
        results.update(_install_ios_devices(ios_devices, ios_apps))

    print("===== Summary =====")
    for dev_id, ok in results.items():
        print(f"{'ready ' if ok else 'FAILED'}  {dev_id}")
    return 0 if all(results.values()) else 1


def cmd_delete(args: argparse.Namespace) -> int:
    apply_adb_host(args.adb_host)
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
