#!/usr/bin/env python3
"""Unified CLI for local device discovery, setup, app syncing, and testing across Android and iOS.

Supports Android emulators/devices (adb + frida-server), iOS Simulators (local Frida or network
Gadget), and non-rooted iOS devices (network Frida Gadget, `-n Gadget`).

Usage:
  uv run scripts/devices.py list [--platform android|ios]
  uv run scripts/devices.py prepare [-d <id> ...] [--frida-version <version>]
  uv run scripts/devices.py sync [<app> ...] [-d <id> ...] [-c]
  uv run scripts/devices.py test-agent [-d <id> ...] [--platform android|ios] [-a] [-g <regex>]
  uv run scripts/devices.py test-integration [-d <id> ...] [--platform android|ios] [-a] [<pytest args>...]
  uv run scripts/devices.py check [-d <id> ...] [--platform android|ios] [--skip unit,agent,integration] [-k <pattern>]

Network Gadget targets (e.g. an iOS device on 192.168.x.x:27042 or Simulator on host.docker.internal:27042)
can be configured in `.frooky-devices.yaml` (see `.frooky-devices.yaml.example`) or passed ad-hoc via
`--frida-host <host:port>`.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform as py_platform
import shutil
import subprocess
import sys
import time
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path

from _devices import (
    ADB_TIMEOUT,
    ANDROID_TARGET_APPS_DIR,
    APPIUM_DEFAULT,
    APPIUM_DEFAULT_PORT,
    DEFAULT_CONFIG_PATH,
    DEFAULT_IOS_BUNDLE_ID,
    ROOT,
    Device,
    appium_reachable,
    appium_restart_app,
    appium_server_url,
    discover_devices,
    package_id,
    probe_remote_frida,
    target_apps,
    with_port,
)

AGENT_DIR = ROOT / "frooky" / "agent"
INTEGRATION_TESTS_DIR = ROOT / "tests" / "host" / "integration"
SUMMARIZE = ROOT / ".github" / "scripts" / "summarize-test-results.py"
ADB_DEFAULT_PORT = 5037
INSTALL_TIMEOUT = 300  # seconds
DEVICE_TIMEOUT = 10  # seconds
GOOGLE_DIALER = "com.google.android.dialer"
AOSP_DIALER = "com.android.dialer"
IOS_AGENT_TEST_PATHS = ["./src/ios", "./src/shared", "./src/native", "./src/FrookyAgent.test.ts"]
CHECK_STEPS = ("unit", "agent", "integration")
ICONS = {"passed": "✅", "failed": "❌", "skipped": "⏭️"}


@dataclass
class StepResult:
    name: str
    status: str  # passed, failed, skipped
    duration: float = 0.0
    note: str = ""
    summary: str = ""


@dataclass
class DeviceCheck:
    device: Device
    error: str
    results: list[StepResult]


def _add_common_args(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--config", type=Path, default=DEFAULT_CONFIG_PATH, help=f"Device config YAML (default: {DEFAULT_CONFIG_PATH.name})")
    parser.add_argument("--adb-host", metavar="IP[:PORT]", help=f"Remote adb server (default port {ADB_DEFAULT_PORT}; overrides $ADB_SERVER_SOCKET)")
    parser.add_argument("--appium", metavar="IP[:PORT]|URL", help=f"Appium server (default: $APPIUM_URL, else {APPIUM_DEFAULT}:{APPIUM_DEFAULT_PORT})")


def _add_selection_args(parser: argparse.ArgumentParser, allow_all: bool = False) -> None:
    parser.add_argument("-d", "-s", "--device", dest="devices", action="append", help="Target device ID/serial (repeatable)")
    parser.add_argument("--platform", choices=("android", "ios"), help="Limit to one platform")
    if allow_all:
        parser.add_argument("-a", "--all", action="store_true", help="Run on every matching device, one after another")
    parser.add_argument("--frida-host", metavar="HOST[:PORT]", help="Ad-hoc remote Frida host (e.g. 192.168.86.209:27042 or host.docker.internal:27042)")
    parser.add_argument("--frida-target", default="Gadget", help="Process name for --frida-host Gadget targets (default: Gadget)")
    parser.add_argument("--udid", help="Appium UDID for an ad-hoc --frida-host target")
    parser.add_argument("--kind", choices=("device", "simulator", "emulator"), default="device", help="Device kind for an ad-hoc --frida-host target (default: device)")
    parser.add_argument("--bundle-id", help=f"Target app bundle ID for an ad-hoc --frida-host target (default: {DEFAULT_IOS_BUNDLE_ID})")


def _apply_adb_host(adb_host: str | None) -> None:
    if adb_host:
        os.environ["ADB_SERVER_SOCKET"] = f"tcp:{with_port(adb_host, ADB_DEFAULT_PORT)}"


def _select_devices(args: argparse.Namespace, *, default_all: bool, probe_remote: bool = True) -> list[Device]:
    if getattr(args, "frida_host", None):
        plat = args.platform or "ios"
        host = with_port(args.frida_host, 27042)
        dev = Device(
            id=args.udid or host,
            platform=plat,
            kind=args.kind,
            frida_mode="gadget",
            frida_host=host,
            frida_target=args.frida_target,
            appium_udid=args.udid,
            bundle_id=args.bundle_id or (DEFAULT_IOS_BUNDLE_ID if plat == "ios" else None),
            source="cli",
        )
        return [probe_remote_frida(dev) if probe_remote else dev]

    all_devices = discover_devices(config_path=args.config, platform=args.platform, probe_remote=probe_remote)
    if args.devices:
        by_id = {d.id: d for d in all_devices}
        selected: list[Device] = []
        missing: list[str] = []
        for req in args.devices:
            if req in by_id:
                selected.append(by_id[req])
            else:
                match = next((d for d in all_devices if d.appium_udid == req or d.frida_host == req), None)
                if match:
                    selected.append(match)
                else:
                    missing.append(req)
        if missing:
            available = ", ".join(d.id for d in all_devices) or "none"
            sys.exit(f"Unknown device(s): {', '.join(missing)} (available: {available})")
        return selected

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


# --- list ---


def cmd_list(args: argparse.Namespace) -> int:
    _apply_adb_host(args.adb_host)
    devices = discover_devices(config_path=args.config, platform=args.platform, probe_remote=True)
    if not devices:
        print("No devices found.")
        if not args.config.is_file():
            print(f"Tip: copy {DEFAULT_CONFIG_PATH.name}.example to {DEFAULT_CONFIG_PATH.name} to configure remote iOS Gadget targets.")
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

    if not args.config.is_file():
        print(f"\nTip: copy {DEFAULT_CONFIG_PATH.name}.example to {DEFAULT_CONFIG_PATH.name} to include remote iOS Gadget targets.")
    return 0


# --- prepare ---


def cmd_prepare(args: argparse.Namespace) -> int:
    _apply_adb_host(args.adb_host)
    selected = _select_devices(args, default_all=True, probe_remote=False)
    android_ids = [d.id for d in selected if d.platform == "android"]
    skipped_ios = [d.id for d in selected if d.platform == "ios"]
    for ios_id in skipped_ios:
        print(f"Skipping {ios_id}: iOS targets do not require frida-server preparation.")
    if not android_ids:
        if skipped_ios:
            return 0
        sys.exit("No Android device attached (adb devices)")

    cmd = [sys.executable, str(ROOT / "scripts" / "prepare_android_devices.py")]
    for serial in android_ids:
        cmd += ["-s", serial]
    if args.frida_version:
        cmd += ["--frida-version", args.frida_version]
    return subprocess.run(cmd).returncode


# --- sync ---


def _make_android(target: str, app: str, serial: str | None = None, capture: bool = False) -> subprocess.CompletedProcess[str]:
    env = {**os.environ, "ANDROID_SERIAL": serial} if serial else None
    return subprocess.run(
        ["make", target, f"TARGET_APP={app}"],
        cwd=ANDROID_TARGET_APPS_DIR,
        env=env,
        capture_output=capture,
        text=True,
        timeout=None if target == "build" else INSTALL_TIMEOUT,
    )


def _build_android_app(app: str, clean: bool) -> str:
    print(f"===== Building {app}{' (clean)' if clean else ''} =====", flush=True)
    if clean and _make_android("clean", app).returncode != 0:
        sys.exit(f"make clean TARGET_APP={app} failed")
    if _make_android("build", app).returncode != 0:
        sys.exit(f"make build TARGET_APP={app} failed")
    return hashlib.sha256((ANDROID_TARGET_APPS_DIR / "dist" / f"{app}.apk").read_bytes()).hexdigest()


def _android_installed_hash(serial: str, app: str) -> str | None:
    paths = subprocess.run(["adb", "-s", serial, "shell", "pm", "path", package_id(app)], capture_output=True, text=True, timeout=ADB_TIMEOUT).stdout.split()
    base = next((p.removeprefix("package:") for p in paths if p.endswith("/base.apk")), None)
    if base is None:
        return None
    output = subprocess.run(["adb", "-s", serial, "shell", "sha256sum", base], capture_output=True, text=True, timeout=ADB_TIMEOUT).stdout
    return output.split()[0] if output else ""


def _sync_android_app(serial: str, app: str, apk_hash: str) -> bool:
    current = _android_installed_hash(serial, app)
    if current == apk_hash:
        print(f"  ok    {app} up to date", flush=True)
        return True
    if current is not None:
        _make_android("uninstall", app, serial, capture=True)
    result = _make_android("install", app, serial, capture=True)
    if result.returncode != 0 or _android_installed_hash(serial, app) != apk_hash:
        print(f"  FAIL  {app}: install failed\n{(result.stdout + result.stderr).strip()}", flush=True)
        return False
    print(f"  ok    {app} {'updated' if current is not None else 'installed'}", flush=True)
    return True


def cmd_sync(args: argparse.Namespace) -> int:
    _apply_adb_host(args.adb_host)
    apps = target_apps("android")
    unknown = [app for app in args.apps if app not in apps]
    if unknown:
        sys.exit(f"Unknown Android target app: {', '.join(unknown)} (available: {', '.join(apps)})")

    selected = _select_devices(args, default_all=True, probe_remote=False)
    android_devices = [d for d in selected if d.platform == "android" and d.state == "ready"]
    for d in selected:
        if d.platform == "ios":
            print(f"Skipping {d.id}: iOS target apps are assumed to be installed already.")
    if not android_devices:
        sys.exit("No ready Android device attached (adb devices)")

    hashes = {app: _build_android_app(app, args.clean) for app in (args.apps or apps)}
    results = {}
    for device in android_devices:
        print(f"===== {device.id} =====", flush=True)
        results[device.id] = all(_sync_android_app(device.id, app, apk_hash) for app, apk_hash in hashes.items())

    print("===== Summary =====")
    for serial, ok in results.items():
        print(f"{'ready ' if ok else 'FAILED'}  {serial}")
    return 0 if all(results.values()) else 1


# --- test-agent ---


def _android_installed_apps(serial: str) -> set[str]:
    try:
        import frida

        dev = frida.get_device(serial, timeout=DEVICE_TIMEOUT)
        return {app.identifier for app in dev.enumerate_applications()}
    except Exception:
        return set()


def _agent_test_command(device: Device, appium_url: str, *, pattern: str | None = None, report: Path | None = None, extra_args: list[str] | None = None, restart_gadget: bool = True) -> tuple[list[str], dict[str, str], str]:
    """Returns (cmd, env, note) for running frida-test on `device`."""
    env = dict(os.environ)
    extra = list(extra_args or [])
    if pattern:
        extra += ["-g", pattern]
    if report:
        extra += ["-o", str(report)]

    has_paths = any(not arg.startswith("-") for arg in (extra_args or []))
    if device.platform == "android":
        note = ""
        if "FRIDA_TEST_APP" not in env:
            apps = _android_installed_apps(device.id)
            if apps and GOOGLE_DIALER not in apps and AOSP_DIALER in apps:
                env["FRIDA_TEST_APP"] = AOSP_DIALER
                note = f"in {AOSP_DIALER} (no Google dialer)"
        npm_script = "frida-test:android" if has_paths else "test:android"
        return ["npm", "run", npm_script, "--", "-D", device.id, *extra], env, note

    # iOS
    if device.frida_mode == "gadget":
        if not device.frida_host:
            raise RuntimeError(f"iOS Gadget target {device.id} has no fridaHost configured")
        bundle_id = device.bundle_id or DEFAULT_IOS_BUNDLE_ID
        if restart_gadget:
            if not appium_reachable(appium_url):
                raise RuntimeError(f"Appium not reachable at {appium_url}/status (needed to launch/restart {bundle_id} for Gadget)")
            appium_restart_app(appium_url, device, bundle_id)
        cmd = ["npx", "frida-test", "-H", device.frida_host, "-n", device.frida_target or "Gadget"]
        if device.kind == "simulator":
            cmd.append("--disable-exit-monitor")
        cmd += extra if has_paths else [*extra, *IOS_AGENT_TEST_PATHS]
        return cmd, env, f"gadget {device.frida_host}"

    if device.frida_mode == "local":
        if device.bundle_id:
            env.setdefault("FRIDA_TEST_APP", device.bundle_id)
        npm_script = "frida-test:ios:simulator" if has_paths else "test:ios:simulator"
        return ["npm", "run", npm_script, "--", *extra], env, "simulator local"

    # jailbroken iOS USB with frida-server
    dev_args = ["-D", device.frida_device or device.id]
    if device.bundle_id:
        env.setdefault("FRIDA_TEST_APP", device.bundle_id)
    npm_script = "frida-test:ios" if has_paths else "test:ios"
    return ["npm", "run", npm_script, "--", *dev_args, *extra], env, ""


def cmd_test_agent(args: argparse.Namespace, extra_args: list[str]) -> int:
    _apply_adb_host(args.adb_host)
    appium_url = appium_server_url(args.appium)
    selected = _select_devices(args, default_all=False, probe_remote=True)
    if not selected:
        sys.exit("No matching device found (run `uv run scripts/devices.py list`)")

    results: dict[str, int] = {}
    for device in selected:
        title = device.title()
        if len(selected) > 1:
            print(f"===== {title} =====", flush=True)
        try:
            cmd, env, _ = _agent_test_command(device, appium_url, pattern=args.pattern, extra_args=extra_args, restart_gadget=not args.no_restart)
        except RuntimeError as err:
            print(f"ERROR ({title}): {err}", file=sys.stderr)
            results[title] = 1
            continue
        results[title] = subprocess.run(cmd, cwd=AGENT_DIR, env=env).returncode

    if len(results) > 1:
        print("===== Summary =====")
        for title, code in results.items():
            print(f"{'passed' if code == 0 else 'FAILED'}  {title}")
    return 0 if all(code == 0 for code in results.values()) else 1


# --- test-integration ---


def _integration_env(device: Device, appium_url: str) -> dict[str, str]:
    drop = {"DEVICE_UDID", "ANDROID_SERIAL", "IOS_FRIDA_DEVICE", "IOS_FRIDA_HOST", "IOS_FRIDA_TARGET", "IOS_APP_BUNDLE_ID", "IOS_IS_SIMULATOR"}
    env = {k: v for k, v in os.environ.items() if k not in drop}
    env["APPIUM_URL"] = appium_url

    if device.platform == "android":
        env["ANDROID_SERIAL"] = device.id
    else:
        if device.appium_udid:
            env["DEVICE_UDID"] = device.appium_udid
        if device.frida_mode == "gadget" and device.frida_host:
            env["IOS_FRIDA_HOST"] = device.frida_host
            env["IOS_FRIDA_TARGET"] = device.frida_target or "Gadget"
        elif device.frida_mode == "server":
            env["IOS_FRIDA_DEVICE"] = device.frida_device or device.id
        if device.bundle_id and device.bundle_id != DEFAULT_IOS_BUNDLE_ID:
            env["IOS_APP_BUNDLE_ID"] = device.bundle_id
        if device.kind == "simulator":
            env["IOS_IS_SIMULATOR"] = "1"
    return env


def _run_pytest_for_device(device: Device, appium_url: str, pytest_args: list[str]) -> int:
    env = _integration_env(device, appium_url)
    default_dir = INTEGRATION_TESTS_DIR / device.platform
    has_path = any(not arg.startswith("-") and Path(arg.split("::")[0]).exists() for arg in pytest_args)
    cmd = [sys.executable, "-m", "pytest", *([] if has_path else [str(default_dir)]), *pytest_args]
    return subprocess.run(cmd, env=env).returncode


def cmd_test_integration(args: argparse.Namespace, pytest_args: list[str]) -> int:
    _apply_adb_host(args.adb_host)
    appium_url = appium_server_url(args.appium)
    if not appium_reachable(appium_url):
        sys.exit(f"Appium not reachable at {appium_url}/status (--appium <ip>[:<port>])")

    selected = _select_devices(args, default_all=False, probe_remote=True)
    if not selected:
        sys.exit("No matching device found (run `uv run scripts/devices.py list`)")

    results: dict[str, int] = {}
    for device in selected:
        title = device.title()
        if len(selected) > 1:
            print(f"===== {title} =====", flush=True)
        results[title] = _run_pytest_for_device(device, appium_url, pytest_args)

    if len(results) > 1:
        print("===== Summary =====")
        for title, code in results.items():
            print(f"{'passed' if code == 0 else 'FAILED'}  {title}")
    return 0 if all(code == 0 for code in results.values()) else 1


# --- check (multi-platform report) ---


def _run_logged(cmd: list[str], log: Path, cwd: Path = ROOT, env: dict[str, str] | None = None) -> int:
    print(f"\n$ {' '.join(cmd)}", flush=True)
    with log.open("a", encoding="utf-8") as handle:
        handle.write(f"\n$ {' '.join(cmd)}\n")
        process = subprocess.Popen(cmd, cwd=cwd, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding="utf-8", errors="replace")
        assert process.stdout is not None
        for line in process.stdout:
            sys.stdout.write(line)
            handle.write(line)
        return process.wait()


def _output_of(cmd: list[str]) -> str:
    try:
        return subprocess.run(cmd, cwd=ROOT, capture_output=True, text=True, timeout=30).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return "not found"


def _summarize(kind: str, report: Path, title: str) -> str:
    if not report.exists():
        return ""
    env = {k: v for k, v in os.environ.items() if k != "GITHUB_STEP_SUMMARY"}
    return subprocess.run([sys.executable, str(SUMMARIZE), kind, str(report), title], capture_output=True, text=True, env=env).stdout


def _step(name: str, cmd: list[str], log: Path, cwd: Path = ROOT, report: tuple[str, Path, str] | None = None, env: dict[str, str] | None = None) -> StepResult:
    start = time.monotonic()
    code = _run_logged(cmd, log, cwd, env)
    result = StepResult(name, "passed" if code == 0 else "failed", time.monotonic() - start)
    if code != 0:
        result.note = f"exit code {code}, see {log.name}"
    if report:
        result.summary = _summarize(*report)
    return result


def _host_info() -> dict[str, str]:
    import frida

    return {
        "OS": f"{py_platform.system()} {py_platform.release()}",
        "OS version": py_platform.mac_ver()[0] or py_platform.version(),
        "Machine": py_platform.machine(),
        "Python": py_platform.python_version(),
        "Node": _output_of(["node", "--version"]),
        "frida (Python)": frida.__version__,
        "frooky commit": _output_of(["git", "--no-pager", "rev-parse", "--short", "HEAD"]) + (" (dirty)" if _output_of(["git", "--no-pager", "status", "--porcelain"]) else ""),
    }


def _md_table(rows: dict[str, str]) -> str:
    return "| | |\n| --- | --- |" + "".join(f"\n| {k} | {v} |" for k, v in rows.items())


def _steps_table(results: list[StepResult]) -> str:
    return "| Step | Result | Duration | Note |\n| --- | --- | --- | --- |" + "".join(f"\n| {r.name} | {ICONS[r.status]} {r.status} | {r.duration:.0f} s | {r.note} |" for r in results)


def _check_one_device(device: Device, appium_url: str, out: Path, skip: set[str], pattern: str | None) -> DeviceCheck:
    name = device.safe_name()
    print(f"\n{'=' * 20} {name} {'=' * 20}", flush=True)
    log = out / f"platform-check-{name}.log"
    dev_out = out / name
    dev_out.mkdir(parents=True, exist_ok=True)
    print("Device:", json.dumps(device.info_dict(), indent=2))

    error = ""
    if device.platform == "android" and device.state != "ready":
        error = f"adb state: {device.state}"

    results: list[StepResult] = []
    if "agent" in skip:
        results.append(StepResult("agent", "skipped", note="--skip"))
    elif error:
        results.append(StepResult("agent", "failed", note=error))
    elif shutil.which("npm") is None:
        results.append(StepResult("agent", "failed", note="npm not found"))
    else:
        report = dev_out / "test-results-agent.json"
        try:
            cmd, env, note = _agent_test_command(device, appium_url, report=report, restart_gadget=True)
            res = _step("agent", cmd, log, cwd=AGENT_DIR, report=("frida-test", report, f"Agent tests ({device.id})"), env=env)
            if note:
                res.note = " ".join(filter(None, [res.note, note]))
            results.append(res)
        except RuntimeError as err:
            results.append(StepResult("agent", "failed", note=str(err)))

    if "integration" in skip:
        results.append(StepResult("integration", "skipped", note="--skip"))
    elif error:
        results.append(StepResult("integration", "failed", note=error))
    elif not appium_reachable(appium_url):
        results.append(StepResult("integration", "skipped", note=f"Appium not reachable at {appium_url}"))
    else:
        missing_apps: list[str] = []
        if device.platform == "android":
            installed = _android_installed_apps(device.id)
            if installed:
                expected = {package_id(app) for app in target_apps("android")}
                missing_apps = sorted(expected - installed)
        if missing_apps:
            results.append(StepResult("integration", "skipped", note=f"target apps not installed: {', '.join(missing_apps)} (`uv run scripts/devices.py sync -d {device.id}`)"))
        else:
            report = dev_out / "test-results-integration.jsonl"
            cmd = [sys.executable, "-m", "pytest", str(INTEGRATION_TESTS_DIR / device.platform), f"--report-log={report}"]
            if pattern:
                cmd += ["-k", pattern]
            results.append(_step("integration", cmd, log, report=("pytest", report, f"Integration tests ({device.id})"), env=_integration_env(device, appium_url)))

    return DeviceCheck(device, error, results)


def cmd_check(args: argparse.Namespace) -> int:
    _apply_adb_host(args.adb_host)
    appium_url = appium_server_url(args.appium)
    skip = {s.strip() for s in args.skip.split(",") if s.strip()}
    if unknown := skip - set(CHECK_STEPS):
        sys.exit(f"Unknown step(s): {', '.join(sorted(unknown))} (valid: {', '.join(CHECK_STEPS)})")

    checks_devices = not {"agent", "integration"} <= skip
    selected = _select_devices(args, default_all=True, probe_remote=True) if checks_devices else []
    if checks_devices and not selected:
        sys.exit("No matching device found; pass --skip agent,integration to check only the host")

    labels = list(dict.fromkeys(filter(None, (d.version_label() for d in selected))))
    out = (args.out or ROOT / ".platform-check" / "_".join([datetime.now().strftime("%Y%m%d-%H%M%S"), *labels])).resolve()
    out.mkdir(parents=True, exist_ok=True)
    log = out / "platform-check.log"

    host = _host_info()
    print("Host:", json.dumps(host, indent=2))

    host_results: list[StepResult] = []
    device_checks: list[DeviceCheck] = []

    build = _step("build", ["uv", "run", "scripts/compile_agent.py", "--dev"], log)
    host_results.append(build)
    if build.status == "passed":
        if "unit" in skip:
            host_results.append(StepResult("unit", "skipped", note="--skip"))
        else:
            report = out / "test-results-unit.jsonl"
            host_results.append(_step("unit", [sys.executable, "-m", "pytest", "tests/host/unit", f"--report-log={report}"], log, report=("pytest", report, "Host unit tests")))
        device_checks = [_check_one_device(dev, appium_url, out, skip, args.pattern) for dev in selected]

    environment = {
        "host": host,
        "adbServer": os.environ.get("ADB_SERVER_SOCKET", "local"),
        "appium": appium_url,
        "devices": [{"id": c.device.id, "device": c.device.info_dict(), "deviceError": c.error} for c in device_checks],
    }
    (out / "environment.json").write_text(json.dumps(environment, indent=2), encoding="utf-8")

    parts = ["# frooky platform check", datetime.now().isoformat(timespec="seconds"), "## Host", _md_table(host), _steps_table(host_results)]
    parts += [r.summary for r in host_results if r.summary]
    for c in device_checks:
        parts += [f"## Device {c.device.title()}", _md_table(c.device.info_dict()), _steps_table(c.results)]
        parts += [r.summary for r in c.results if r.summary]
    report_path = out / "report.md"
    report_path.write_text("\n\n".join(parts) + "\n", encoding="utf-8")

    print(f"\n{'=' * 60}")
    for r in host_results:
        print(f"{ICONS[r.status]} {'host':<38} {r.name:<12} {r.status:<8} {r.note}")
    for c in device_checks:
        for r in c.results:
            print(f"{ICONS[r.status]} {c.device.title():<38} {r.name:<12} {r.status:<8} {r.note}")
    print(f"\nReport: {report_path}")
    all_results = host_results + [r for c in device_checks for r in c.results]
    return 1 if any(r.status == "failed" for r in all_results) else 0


# --- CLI parser ---


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0], formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)

    p_list = sub.add_parser("list", help="List all discovered and configured Android/iOS targets")
    _add_common_args(p_list)
    p_list.add_argument("--platform", choices=("android", "ios"), help="Limit to one platform")

    p_prep = sub.add_parser("prepare", help="Prepare Android devices (root, SELinux, frida-server)")
    _add_common_args(p_prep)
    _add_selection_args(p_prep)
    p_prep.add_argument("--frida-version", help="frida-server version to install on Android devices")

    p_sync = sub.add_parser("sync", help="Build and install Android target apps (skips iOS)")
    _add_common_args(p_sync)
    _add_selection_args(p_sync)
    p_sync.add_argument("apps", nargs="*", metavar="app", help="Android apps to sync (default: all)")
    p_sync.add_argument("-c", "--clean", action="store_true", help="Clean before building")

    p_agent = sub.add_parser("test-agent", help="Run TypeScript agent tests (frida-test) on selected device(s)")
    _add_common_args(p_agent)
    _add_selection_args(p_agent, allow_all=True)
    p_agent.add_argument("-g", dest="pattern", help="Regex matching test names (passed to frida-test -g)")
    p_agent.add_argument("--no-restart", action="store_true", help="Do not restart the app via Appium before attaching to a Gadget target")

    p_int = sub.add_parser("test-integration", help="Run host integration tests (pytest) on selected device(s)")
    _add_common_args(p_int)
    _add_selection_args(p_int, allow_all=True)

    p_check = sub.add_parser("check", help="Run build, host unit, agent, and integration tests and write a report")
    _add_common_args(p_check)
    _add_selection_args(p_check)
    p_check.add_argument("--skip", default="", help=f"Comma-separated steps to skip: {', '.join(CHECK_STEPS)}")
    p_check.add_argument("-k", dest="pattern", help="Only run integration tests matching this pytest -k pattern")
    p_check.add_argument("--out", type=Path, help="Report directory (default: .platform-check/<timestamp>)")

    return parser


def main() -> int:
    parser = build_parser()
    # Pass unknown flags through to pytest or frida-test on test-* subcommands
    if len(sys.argv) >= 2 and sys.argv[1] in ("test-agent", "test-integration"):
        args, extra = parser.parse_known_args()
        if extra and extra[0] == "--":
            extra = extra[1:]
        if args.command == "test-agent":
            return cmd_test_agent(args, extra)
        return cmd_test_integration(args, extra)

    args = parser.parse_args()
    if args.command == "list":
        return cmd_list(args)
    if args.command == "prepare":
        return cmd_prepare(args)
    if args.command == "sync":
        return cmd_sync(args)
    if args.command == "check":
        return cmd_check(args)
    parser.error(f"Unknown command: {args.command}")
    return 2


if __name__ == "__main__":
    sys.exit(main())
