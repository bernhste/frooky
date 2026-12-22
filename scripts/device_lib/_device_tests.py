from __future__ import annotations

import argparse
import subprocess
import sys
import threading
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

from device_lib._appium import appium_restart_app, ios_wda_platform_version
from device_lib._device import AGENT_DIR, DEFAULT_ANDROID_PACKAGE_ID, DEFAULT_IOS_BUNDLE_ID, ROOT, Device, parse_host_port, wda_url
from device_lib._device_apps import android_installed_apps
from device_lib._device_selection import apply_adb_host, check_reachable, ready_appium_url, ready_appium_urls, select_devices
from device_lib._frida_gadget import frida_gadget_bundle_id
from device_lib._ios_host_discovery import GADGET_DEFAULT_PORT

INTEGRATION_TESTS_DIR = ROOT / "tests" / "host" / "integration"
APPIUM_BASE_SYSTEM_PORT = 8210
# The files that `./src/FrookyAgent.*.test.ts` in the test scripts of package.json stands for: frida-test takes no patterns.
FROOKY_AGENT_TEST_PATHS = sorted(f"./src/{path.name}" for path in (AGENT_DIR / "src").glob("FrookyAgent.*.test.ts"))
# What depends on the device: some FrookyAgent tests install real hooks.
DEVICE_AGENT_TEST_PATHS = ["./src/gum", "./src/native", *FROOKY_AGENT_TEST_PATHS]
ANDROID_ONLY_TEST_PATHS = ["./src/android", *DEVICE_AGENT_TEST_PATHS]
IOS_ONLY_TEST_PATHS = ["./src/ios", *DEVICE_AGENT_TEST_PATHS]
ANDROID_AGENT_TEST_PATHS = ["./src/android", "./src/shared", *DEVICE_AGENT_TEST_PATHS]
IOS_AGENT_TEST_PATHS = ["./src/ios", "./src/shared", *DEVICE_AGENT_TEST_PATHS]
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
    "--spawn",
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
    "--output",
    "-g",
    "--grep",
    "--reporter",
    "-t",
    "--timeout",
    "-d",
    "--delay",
}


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
    return any(arg in ("-o", "--output", "--report-log", "--junitxml") or arg.startswith(("--output=", "--report-log=", "--junitxml=")) for arg in args or [])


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
        for index, (device, title) in enumerate(zip(devices, titles, strict=True)):
            if len(devices) > 1:
                print(f"===== {title} =====", flush=True)
            code, _ = run_one(index, device, title, False)
            results[title] = code
    else:
        print(f"Running across {len(devices)} devices in parallel (jobs={jobs})...", flush=True)
        print_lock = threading.Lock()
        results_by_index: dict[int, int] = {}
        with ThreadPoolExecutor(max_workers=jobs) as pool:
            futures = {pool.submit(run_one, index, device, title, True): (index, title) for index, (device, title) in enumerate(zip(devices, titles, strict=True))}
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


def _check_open_gadget(device: Device, bundle_id: str, target_name: str) -> None:
    actual_id = frida_gadget_bundle_id(device.frida_host or "", target=target_name)
    if actual_id is None:
        raise RuntimeError(f"Frida Gadget not reachable at {device.frida_host} (open the app on {device.id})")
    if actual_id != bundle_id:
        raise RuntimeError(f"On-device Gadget bundle ID mismatch on {device.id}: expected {bundle_id}, got {actual_id}")


def _gadget_test_command(device: Device, appium_url: str, extra: list[str], default_paths: list[str], restart_gadget: bool) -> tuple[list[str], str]:
    if not device.frida_host:
        raise RuntimeError(f"Gadget target {device.id} has no fridaHost configured")
    bundle_id = device.bundle_id or (DEFAULT_IOS_BUNDLE_ID if device.platform == "ios" else DEFAULT_ANDROID_PACKAGE_ID)
    target_name = device.frida_target or "Gadget"
    if restart_gadget:
        appium_restart_app(appium_url, device, bundle_id)
    elif device.platform == "ios":
        _check_open_gadget(device, bundle_id, target_name)
    return ["npx", "frida-test", "-H", device.frida_host, "-n", target_name, *extra, *default_paths], f"app {bundle_id} (gadget {device.frida_host})"


def _check_android_app_installed(device: Device, env: dict[str, str]) -> None:
    if "FRIDA_TEST_APP" in env:
        return
    apps = android_installed_apps(device)
    if apps and DEFAULT_ANDROID_PACKAGE_ID not in apps:
        raise RuntimeError(f"Target app {DEFAULT_ANDROID_PACKAGE_ID} is not installed on {device.id} (build and install with: `uv run scripts/target_apps.py build -p android value-passing-java && uv run scripts/devices.py install value-passing-java -d {device.id}`)")


def _agent_test_command(
    device: Device,
    appium_url: str,
    *,
    pattern: str | None = None,
    extra_args: list[str] | None = None,
    restart_gadget: bool = True,
    include_shared: bool = True,
) -> tuple[list[str], dict[str, str], str]:
    env = device.env()
    extra = [*(extra_args or []), *(["-g", pattern] if pattern else [])]
    has_paths = _has_frida_test_paths(extra_args)
    android = device.platform == "android"

    if device.frida_mode == "gadget":
        all_paths, own_paths = (ANDROID_AGENT_TEST_PATHS, ANDROID_ONLY_TEST_PATHS) if android else (IOS_AGENT_TEST_PATHS, IOS_ONLY_TEST_PATHS)
        default_paths = [] if has_paths else all_paths if include_shared else own_paths
        cmd, note = _gadget_test_command(device, appium_url, extra, default_paths, restart_gadget)
        return cmd, env, note

    if device.bundle_id:
        env.setdefault("FRIDA_TEST_APP", device.bundle_id)
    device_args: list[str] = []
    notes: list[str] = []
    if android:
        _check_android_app_installed(device, env)
        suite, device_args = "android", ["-D", device.serial]
    elif device.frida_mode == "local":
        suite, notes = "ios:simulator", ["simulator local"]
    else:
        # Jailbroken iOS USB device with frida-server.
        suite, device_args = "ios", ["-D", device.serial]

    if has_paths or include_shared:
        script, paths = (f"frida-test:{suite}" if has_paths else f"test:{suite}"), []
    else:
        script, paths = f"frida-test:{suite}", ANDROID_ONLY_TEST_PATHS if android else IOS_ONLY_TEST_PATHS
        notes.append("without the shared suites")
    return ["npm", "run", script, "--", *device_args, *extra, *paths], env, ", ".join(notes)


def cmd_test_agent(args: argparse.Namespace, extra_args: list[str]) -> int:
    apply_adb_host(args.adb_host)
    selected = select_devices(args, default_all=False, probe_remote=True)
    if not selected:
        sys.exit("No matching device found (run `uv run scripts/devices.py list`)")

    dedup_shared = len(selected) > 1 and not getattr(args, "full", False) and not _has_frida_test_paths(extra_args)
    jobs = _effective_jobs(getattr(args, "jobs", 0), len(selected), extra_args)

    def run_one(index: int, device: Device, title: str, capture: bool) -> tuple[int, str]:
        include_shared = not dedup_shared or index == 0
        restart_gadget = not args.no_restart
        try:
            check_reachable(device)
            cmd, env, note = _agent_test_command(
                device,
                ready_appium_url(args, device) if device.frida_mode == "gadget" and restart_gadget else "",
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
        env.setdefault("FRIDA_TEST_REPORTER", "failures")
        proc = subprocess.run(cmd, cwd=AGENT_DIR, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        return proc.returncode, header + proc.stdout

    return _run_across_devices(selected, jobs, run_one)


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
    apply_adb_host(args.adb_host)
    selected = select_devices(args, default_all=False, probe_remote=True)
    if not selected:
        sys.exit("No matching device found (run `uv run scripts/devices.py list`)")
    appium_urls, problems = ready_appium_urls(args, selected)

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
