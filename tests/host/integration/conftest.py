import contextlib
import io
import json
import os
import plistlib
import re
import signal
import socket
import subprocess
import threading
import time
from importlib.resources import files
from pathlib import Path

import frida
import pytest
import urllib3
from appium import webdriver
from appium.webdriver.common.appiumby import AppiumBy
from device_lib._appium import appium_options, ios_wda_bundle_id, missing_appium_driver_hint
from selenium.common.exceptions import StaleElementReferenceException, TimeoutException, WebDriverException
from selenium.webdriver.support import expected_conditions as EC
from selenium.webdriver.support.ui import WebDriverWait

from frooky.runner.config import load_hook_configs

APPIUM_URL = os.environ.get("APPIUM_URL", "http://127.0.0.1:4723")

# On Linux devcontainers, APPIUM_URL goes through a host socat relay (.devcontainer/host-services.sh)
# and can occasionally drop connections under repeated test churn.
NEW_SESSION_RETRIES = 3
NEW_SESSION_RETRY_DELAY = 2
ANDROID_SERIAL = os.environ.get("ANDROID_SERIAL")
IOS_FRIDA_DEVICE = os.environ.get("IOS_FRIDA_DEVICE")
IOS_FRIDA_HOST = os.environ.get("IOS_FRIDA_HOST")
IOS_FRIDA_TARGET = os.environ.get("IOS_FRIDA_TARGET")
IOS_APP_BUNDLE_ID = os.environ.get("IOS_APP_BUNDLE_ID")
IOS_TEAM_ID = os.environ.get("IOS_TEAM_ID")
IOS_WDA_URL = os.environ.get("IOS_WDA_URL")
IOS_WDA_PLATFORM_VERSION = os.environ.get("IOS_WDA_PLATFORM_VERSION")
# Prebuilt WebDriverAgent DerivedData (e.g. from .github/scripts/ios/build-webdriveragent.sh) to avoid building per run.
WDA_DERIVED_DATA_PATH = os.environ.get("WDA_DERIVED_DATA_PATH")

APP_START_TIMEOUT = 120
APP_LAUNCH_ATTEMPT_TIMEOUT = 45
APP_LAUNCH_RETRIES = 2
GADGET_CLOSE_TIMEOUT = 20
UI_TIMEOUT = 60
NEW_COMMAND_TIMEOUT = 600

IOS_TARGET_APPS_DIR = Path(__file__).resolve().parents[2] / "target-apps" / "ios"

FROOKY_READY_TIMEOUT = 120
MASTG_TEST_TIMEOUT = 120
POLL_INTERVAL = 0.1
# Above frooky's DETACH_TIMEOUT_SECONDS so frooky can finish or time out its own detach first.
FROOKY_STOP_TIMEOUT = 30
# For a run of mastgTest() in an iOS app that already shows the result of an earlier run, where nothing shows its end.
MASTG_RESULT_FALLBACK_WAIT = 10

MAIN_ACTIVITY = "org.owasp.mastestapp.MainActivity"
MASTG_LOG_TAG = "frooky-target"
IOS_LOG_POLL_INTERVAL = 1
IOS_LOG_STREAM_START_TIMEOUT = 10
IOS_START_TAP_RETRY_TIMEOUT = 10
MASTG_STARTED = "mastgTest started"
MASTG_FINISHED = "mastgTest finished"

FROOKY_OUTPUT_NAME = "output.ndjson"
FROOKY_LOG_NAME = "frooky.log"
FROOKY_LOG_LINES = 300

FAILURE_DIR = "test-failures"

FROOKY_READY_PATTERN = re.compile(r"Hooks ready:\s*(\d+) hooked(?:, (\d+) waiting)?")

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


def _adb(*args):
    serial = ["-s", ANDROID_SERIAL] if ANDROID_SERIAL else []
    for attempt in (1, 2, 3):
        try:
            proc = subprocess.run(["adb", *serial, *args], capture_output=True, text=True, timeout=10, check=False)
            # Retry when a forwarded ADB_SERVER_SOCKET resets or fails to reach the host adb server.
            if proc.returncode != 0 and proc.stderr and attempt < 3:
                time.sleep(0.2)
                continue
            return proc.stdout
        except subprocess.TimeoutExpired:
            if attempt == 3:
                return ""
        except (OSError, subprocess.SubprocessError):
            return ""
    return ""


def _android_pid(app_bundle_id):
    pid = _adb("shell", "pidof", app_bundle_id).strip().split(" ")[0]
    return int(pid) if pid.isdigit() else None


def _focused_window():
    lines = _adb("shell", "dumpsys", "window").splitlines()
    # Example: mCurrentFocus=Window{f1884e3 u0 pkg/org.owasp.mastestapp.MainActivity}.
    focus = next((match for line in lines if (match := re.search(r"mCurrentFocus=Window\{(\w+) u\d+ (.*)\}", line))), None)
    if focus is None:
        return None, None
    token, name = focus.groups()
    # Match the window's entry to read its PID from the following mSession=Session{<id> <pid>:...} line.
    start = next((i for i, line in enumerate(lines) if re.match(rf"\s*Window #\d+ Window\{{{token} ", line)), None)
    if start is not None:
        for line in lines[start + 1 :]:
            if session := re.search(r"mSession=Session\{\w+ (\d+):", line):
                return name, int(session.group(1))
            if re.match(r"\s*Window #\d+ ", line):
                break
    return name, None


def _mastg_lines(pid):
    output = _adb("logcat", "-d", "-v", "raw", f"--pid={pid}", "-s", f"{MASTG_LOG_TAG}:I")
    return [line.strip() for line in output.splitlines() if line.strip() in (MASTG_STARTED, MASTG_FINISHED)]


def _wait_for(condition, what, timeout, process=None, chunks=None):
    deadline = time.monotonic() + timeout
    while True:
        result = condition()
        if result:
            return result
        if process is not None and process.poll() is not None:
            _fail(f"frooky exited with {process.returncode} while waiting for {what}", chunks)
        if time.monotonic() > deadline:
            _fail(f"timed out after {timeout} s waiting for {what}", chunks)
        time.sleep(POLL_INTERVAL)


def _wait_for_app_window(app_bundle_id, pid, process=None, chunks=None):
    expected = f"{app_bundle_id}/{MAIN_ACTIVITY}"

    def focused():
        if _android_pid(app_bundle_id) != pid:
            time.sleep(0.2)
            if _android_pid(app_bundle_id) != pid:
                _fail(f"{app_bundle_id} (PID {pid}) is no longer running", chunks)
        name, window_pid = _focused_window()
        if name and ("Not Responding" in name or "Application Error" in name):
            _fail(f"a system dialog has the focus instead of {app_bundle_id}: {name}", chunks)
        return name == expected and window_pid == pid

    _wait_for(focused, f"{expected} (PID {pid}) to have the focus", APP_START_TIMEOUT, process, chunks)


def _start_android_app(app_bundle_id):
    _adb("shell", "am", "force-stop", app_bundle_id)
    _wait_for(lambda: _android_pid(app_bundle_id) is None, f"{app_bundle_id} to stop", APP_START_TIMEOUT)
    output = _adb("shell", "am", "start", "-W", "-n", f"{app_bundle_id}/{MAIN_ACTIVITY}")
    if "Status: ok" not in output:
        pytest.fail(f"am start of {app_bundle_id} failed:\n{output}")
    pid = _android_pid(app_bundle_id)
    if pid is None:
        pytest.fail(f"{app_bundle_id} isn't running after am start:\n{output}")
    _wait_for_app_window(app_bundle_id, pid)
    return pid


def _ensure_android_app(app_bundle_id):
    pid = _android_pid(app_bundle_id)
    if pid is not None and _focused_window() == (f"{app_bundle_id}/{MAIN_ACTIVITY}", pid):
        return pid
    return _start_android_app(app_bundle_id)


@pytest.fixture
def adb():
    return _adb


@pytest.fixture
def start_android_app():
    return _start_android_app


@pytest.fixture
def ensure_android_app():
    return _ensure_android_app


@pytest.fixture(scope="session", autouse=True)
def clear_crash_log():
    # Clear pre-existing crashes so failed tests only report crashes from this session.
    _adb("logcat", "-b", "crash", "-c")


def _record_failure(item, report):
    directory = item.config.rootpath / FAILURE_DIR
    directory.mkdir(exist_ok=True)
    name = re.sub(r"[^\w.-]+", "_", item.name)

    driver = item.funcargs.get("appium_drivers", {}).get("android")
    if driver is not None:
        with contextlib.suppress(WebDriverException, urllib3.exceptions.HTTPError):
            driver.get_screenshot_as_file(str(directory / f"{name}.png"))

    focus = "\n".join(line.strip() for line in _adb("shell", "dumpsys", "window").splitlines() if "mCurrentFocus" in line)
    if focus:
        report.sections.append(("device focus", focus))

    crashes = _adb("logcat", "-d", "-b", "crash")
    if crashes.strip():
        (directory / f"{name}.crash.txt").write_text(crashes)
        report.sections.append(("device crash log", crashes))
        # Clear so subsequent failed tests only report new crashes.
        _adb("logcat", "-b", "crash", "-c")

    events = _adb("logcat", "-d", "-b", "events", "-t", "200")
    am_events = "\n".join(line for line in events.splitlines() if re.search(r"\b(am_anr|am_proc_died|am_kill|am_crash|am_proc_start|am_proc_bound)\b", line))
    if am_events:
        report.sections.append(("device process events", am_events))
    main_log = _adb("logcat", "-d", "-t", "500")
    if am_events or main_log.strip():
        sections = [section for section in (f"=== events ===\n{am_events}" if am_events else "", f"=== main ===\n{main_log}" if main_log.strip() else "") if section]
        (directory / f"{name}.logcat.txt").write_text("\n\n".join(sections))


def _record_ios_failure(item, report):
    directory = item.config.rootpath / FAILURE_DIR
    directory.mkdir(exist_ok=True)
    name = re.sub(r"[^\w.-]+", "_", item.name)

    driver = item.funcargs.get("appium_drivers", {}).get("ios")
    pid = None
    if driver is not None:
        try:
            driver.get_screenshot_as_file(str(directory / f"{name}.png"))
            pid = driver.execute_script("mobile: activeAppInfo").get("pid")
        except (WebDriverException, urllib3.exceptions.HTTPError):
            pass
    if IOS_FRIDA_DEVICE or IOS_FRIDA_HOST:
        return

    # Simulator apps run as local macOS processes, so `sample` can capture their stacks.
    if pid:
        sample = directory / f"{name}.sample.txt"
        subprocess.run(["sample", str(pid), "2", "-file", str(sample)], capture_output=True, timeout=60, check=False)
        if sample.is_file():
            report.sections.append(("app threads (sample)", "\n".join(sample.read_text(errors="replace").splitlines()[:80])))
    simulator = os.environ.get("DEVICE_UDID") or "booted"
    log = subprocess.run(
        ["xcrun", "simctl", "spawn", simulator, "log", "show", "--last", "5m", "--style", "compact", "--predicate", 'process == "MASTestApp"'],
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    ).stdout
    if log.strip():
        (directory / f"{name}.app-log.txt").write_text(log)


def _frooky_log_tail(tmp_path):
    log = tmp_path / FROOKY_LOG_NAME
    if not log.is_file():
        return ""
    text = log.read_bytes().decode("utf8", errors="replace")
    # Keep only the final carriage-return redraw of each status line.
    lines = [next((part for part in reversed(line.split("\r")) if part.strip()), "") for line in text.split("\n")]
    return "\n".join([line for line in lines if line][-FROOKY_LOG_LINES:])


@pytest.hookimpl(wrapper=True)
def pytest_runtest_makereport(item, call):
    report = yield
    if report.failed and report.when in ("setup", "call"):
        verified_apps = getattr(item, "verified_apps", None)
        if verified_apps:
            report.sections.append(("target app (verified on device)", ", ".join(verified_apps)))
        if item.funcargs.get("platform") == "android":
            _record_failure(item, report)
        elif item.funcargs.get("platform") == "ios":
            _record_ios_failure(item, report)
        tmp_path = item.funcargs.get("tmp_path")
        frooky_log = _frooky_log_tail(tmp_path) if tmp_path is not None else ""
        if frooky_log:
            report.sections.append(("frooky output", frooky_log))
    return report


def _matches_subset_pattern_recursive(event, pattern):
    if isinstance(pattern, dict):
        if not isinstance(event, dict):
            return False
        return all(key in event and _matches_subset_pattern_recursive(event[key], value) for key, value in pattern.items())
    if isinstance(pattern, list):
        if not isinstance(event, list) or len(pattern) != len(event):
            return False
        return all(_matches_subset_pattern_recursive(item, expected) for item, expected in zip(event, pattern, strict=True))
    return event == pattern


def _iter_records(output_file_path):
    with open(output_file_path, encoding="utf8", errors="replace") as handle:
        for line in handle:
            try:
                entry = json.loads(line)
            except json.JSONDecodeError:
                continue
            yield entry


def _iter_events(output_file_path):
    # The recorded calls. A record of `--minimal` has no `type`, and is always one.
    return (record for record in _iter_records(output_file_path) if record.get("type", "call") == "call")


@pytest.fixture
def output_records(output_file_path):
    return lambda: list(_iter_records(output_file_path))


@pytest.fixture
def count_matched_events(output_file_path):
    def _count_matched_events(expected_event):
        return sum(1 for event in _iter_events(output_file_path) if _matches_subset_pattern_recursive(event, expected_event))

    return _count_matched_events


@pytest.fixture
def find_matched_events(output_file_path):
    def _find_matched_events(expected_event):
        return [event for event in _iter_events(output_file_path) if _matches_subset_pattern_recursive(event, expected_event)]

    return _find_matched_events


@pytest.fixture(params=["android", "ios"])
def platform(request):
    return request.param


def _app_bundle_id(target_app, platform=None):
    if platform == "ios" and IOS_APP_BUNDLE_ID and target_app == "value-passing":
        return IOS_APP_BUNDLE_ID
    return f"{target_app.replace('-', '_')}.frooky.target.app"


def _ios_target_bundle_ids(*extra):
    bundles = [f"{path.name.replace('-', '_')}.frooky.target.app" for path in sorted(IOS_TARGET_APPS_DIR.iterdir()) if path.is_dir() and path.name not in ("dist", "__pycache__") and not path.name.startswith(".")]
    if IOS_APP_BUNDLE_ID:
        bundles.append(IOS_APP_BUNDLE_ID)
    bundles.extend(app for app in extra if app)
    return list(dict.fromkeys(bundles))


def _ios_active_app_info(driver):
    try:
        return driver.execute_script("mobile: activeAppInfo") or {}
    except (WebDriverException, urllib3.exceptions.HTTPError):
        return {}


def _frooky_device_args(platform):
    if platform == "ios":
        if IOS_FRIDA_HOST:
            return ["-H", IOS_FRIDA_HOST]
        return ["-D", IOS_FRIDA_DEVICE] if IOS_FRIDA_DEVICE else []
    return ["-D", ANDROID_SERIAL] if ANDROID_SERIAL else ["-U"]


def _frooky_attach_args(platform, pid):
    if platform == "ios" and IOS_FRIDA_TARGET:
        return ["-n", IOS_FRIDA_TARGET]
    return ["-p", str(pid)]


def _frida_host_reachable(address):
    host, port_s = address.rsplit(":", 1) if ":" in address else (address, "27042")
    try:
        with socket.create_connection((host, int(port_s)), timeout=1):
            return True
    except OSError:
        return False


def _frida_gadget_ready(address, target=None):
    if not _frida_host_reachable(address):
        return False
    expected = target or IOS_FRIDA_TARGET or "Gadget"
    try:
        remote = frida.get_device_manager().add_remote_device(address)
        return expected in {proc.name for proc in remote.enumerate_processes()}
    except Exception:
        return False


def _poll_until(condition, timeout):
    deadline = time.monotonic() + timeout
    while time.monotonic() <= deadline:
        result = condition()
        if result:
            return result
        time.sleep(POLL_INTERVAL)
    return None


def _wait_for_frida_host(address, timeout=APP_START_TIMEOUT):
    target = IOS_FRIDA_TARGET or "Gadget"
    _wait_for(lambda: _frida_gadget_ready(address, target), f"Frida Gadget ({target}) at {address} to respond", timeout)


@pytest.fixture
def frooky_device_args(platform):
    return _frooky_device_args(platform)


@pytest.fixture
def frooky_attach_args(platform):
    return lambda pid: _frooky_attach_args(platform, pid)


@pytest.fixture
def frida_device():
    return frida.get_device(ANDROID_SERIAL, timeout=10) if ANDROID_SERIAL else frida.get_usb_device(timeout=10)


def _simulator_window_open():
    return subprocess.run(["pgrep", "-f", "Simulator.app/Contents/MacOS/Simulator"], capture_output=True, check=False).returncode == 0


def _build_options(platform, app_bundle_id):
    options = appium_options(
        platform,
        udid=os.environ.get("DEVICE_UDID") or (ANDROID_SERIAL if platform == "android" else None),
        team_id=IOS_TEAM_ID,
        wda_bundle_id=ios_wda_bundle_id(IOS_TEAM_ID) if IOS_TEAM_ID else None,
        wda_platform_version=IOS_WDA_PLATFORM_VERSION,
        new_command_timeout=NEW_COMMAND_TIMEOUT,
    )
    if platform == "android":
        options.set_capability("appium:appPackage", app_bundle_id)
        options.set_capability("appium:appActivity", MAIN_ACTIVITY)
        if system_port := os.environ.get("APPIUM_SYSTEM_PORT"):
            options.set_capability("appium:systemPort", int(system_port))
    else:
        options.set_capability("appium:bundleId", app_bundle_id)
        # Avoid Appium restarting a headless simulator (CI), while preserving an open Simulator window locally.
        if not IOS_FRIDA_DEVICE and not IOS_FRIDA_HOST and not _simulator_window_open():
            options.set_capability("appium:isHeadless", True)
        if WDA_DERIVED_DATA_PATH:
            options.set_capability("appium:usePrebuiltWDA", True)
            options.set_capability("appium:derivedDataPath", WDA_DERIVED_DATA_PATH)
            # Milliseconds; the first launch installs the runner in a freshly booted simulator.
            options.set_capability("appium:wdaLaunchTimeout", 120_000)
    return options


# What an iOS target app shows once mastgTest() has finished.
IOS_MASTG_RESULT = (AppiumBy.XPATH, '//XCUIElementTypeStaticText[contains(@label, "MASTG-DEMO-")]')


def _ios_result_shown(driver):
    try:
        return bool(driver.find_elements(*IOS_MASTG_RESULT))
    except WebDriverException:
        return False


def _start_button(platform, app_bundle_id=None):
    if platform != "android":
        return (AppiumBy.ACCESSIBILITY_ID, "Start")
    if app_bundle_id:
        return (AppiumBy.XPATH, f'//*[@package="{app_bundle_id}" and contains(@text, "Start")]')
    return (AppiumBy.XPATH, '//*[contains(@text, "Start")]')


def _wait_for_ios_pid(driver, app_bundle_id):
    def pid():
        info = driver.execute_script("mobile: activeAppInfo") or {}
        return str(info["pid"]) if info.get("bundleId") == app_bundle_id else ""

    return _wait_for(pid, f"the PID of {app_bundle_id}", APP_START_TIMEOUT)


def _new_session(options):
    for attempt in range(1, NEW_SESSION_RETRIES + 1):
        try:
            return webdriver.Remote(APPIUM_URL, options=options)
        except WebDriverException as err:
            if hint := missing_appium_driver_hint("ios" if options.platform_name == "iOS" else "android", str(err)):
                raise RuntimeError(hint) from err
            if attempt == NEW_SESSION_RETRIES:
                raise
            time.sleep(NEW_SESSION_RETRY_DELAY)
        except urllib3.exceptions.MaxRetryError:
            if attempt == NEW_SESSION_RETRIES:
                raise
            time.sleep(NEW_SESSION_RETRY_DELAY)
    raise AssertionError("unreachable: the last attempt returns or raises")


@pytest.fixture(scope="session")
def active_apps():
    return {}


@pytest.fixture(scope="session")
def appium_drivers(active_apps):
    # Share one Appium session per platform because starting UiAutomator2 per test is slow.
    drivers = {}
    yield drivers
    for plat, driver in drivers.items():
        with contextlib.suppress(Exception):
            _stop_apps(driver, plat, active_apps.get(plat), None)
        with contextlib.suppress(Exception):
            driver.quit()


def _stop_apps(driver, platform, previous_app, app_bundle_id):
    if platform == "ios":
        # Both iOS target apps embed Frida Gadget on the same port, so stop every target app before launching one.
        active_bundle = _ios_active_app_info(driver).get("bundleId")
        extra_active = active_bundle if active_bundle and active_bundle.endswith(".frooky.target.app") else None
        apps = _ios_target_bundle_ids(previous_app, app_bundle_id, extra_active)
    else:
        apps = list(dict.fromkeys(app for app in (previous_app, app_bundle_id) if app))

    for app in apps:
        driver.terminate_app(app)
        if platform == "android":
            _wait_for(lambda app=app: _android_pid(app) is None, f"{app} to stop", APP_START_TIMEOUT)

    if platform == "ios" and IOS_FRIDA_HOST and apps and not _poll_until(lambda: not _frida_host_reachable(IOS_FRIDA_HOST), GADGET_CLOSE_TIMEOUT):
        for app in apps:
            driver.terminate_app(app)
        _wait_for(lambda: not _frida_host_reachable(IOS_FRIDA_HOST), f"Frida Gadget at {IOS_FRIDA_HOST} to close", GADGET_CLOSE_TIMEOUT)


def _driver_with_app_stopped(platform, appium_drivers, active_apps, app_bundle_id):
    # Stop the app before every test so a process left stuck by a failed run cannot break later attaches.
    previous_app = active_apps.get(platform)
    driver = appium_drivers.get(platform)
    if driver is not None:
        try:
            _stop_apps(driver, platform, previous_app, app_bundle_id)
            if platform == "android":
                # terminate_app runs over adb, so only a call proxied to UiAutomator2 shows that its instrumentation
                # still runs; it dies with every adb reconnect.
                driver.execute_script("mobile: deviceInfo")
        except (WebDriverException, urllib3.exceptions.HTTPError):
            # Session is gone (e.g. after a UiAutomator2/WDA crash); recreate it below.
            with contextlib.suppress(Exception):
                driver.quit()
            appium_drivers.pop(platform, None)
            driver = None
    if driver is None:
        driver = appium_drivers[platform] = _new_session(_build_options(platform, app_bundle_id))
        _stop_apps(driver, platform, previous_app, app_bundle_id)
    active_apps[platform] = app_bundle_id
    return driver


def _launch_ios_app_once(driver, app_bundle_id, timeout):
    driver.activate_app(app_bundle_id)
    if not _poll_until(lambda: _ios_active_app_info(driver).get("bundleId") == app_bundle_id, timeout):
        active = _ios_active_app_info(driver).get("bundleId")
        raise TimeoutException(f"{app_bundle_id} did not become foreground app (active: {active})")
    if IOS_FRIDA_HOST:
        target = IOS_FRIDA_TARGET or "Gadget"
        if not _poll_until(lambda: _frida_gadget_ready(IOS_FRIDA_HOST, target), timeout):
            raise TimeoutException(f"Frida Gadget ({target}) at {IOS_FRIDA_HOST} did not respond after launching {app_bundle_id}")
        active_after = _ios_active_app_info(driver).get("bundleId")
        if active_after and active_after != app_bundle_id:
            raise TimeoutException(f"Expected {app_bundle_id} in foreground, found {active_after}")
        pid = ""
    else:
        pid = _poll_until(
            lambda: str(info["pid"]) if (info := _ios_active_app_info(driver)).get("bundleId") == app_bundle_id and "pid" in info else "",
            timeout,
        )
        if not pid:
            raise TimeoutException(f"Timed out waiting for PID of {app_bundle_id}")
    WebDriverWait(driver, timeout).until(lambda d: bool(d.find_elements(*_start_button("ios", app_bundle_id))))
    return pid


def _ios_simulator_app_id(pid):
    if not pid:
        return None
    try:
        processes = frida.get_local_device().enumerate_processes(pids=[int(pid)], scope="full")
    except Exception:
        return None
    for proc in processes:
        exe_path = proc.parameters.get("path")
        if not exe_path:
            continue
        info_plist = Path(exe_path).parent / "Info.plist"
        if info_plist.is_file():
            try:
                return plistlib.loads(info_plist.read_bytes()).get("CFBundleIdentifier")
            except Exception:
                return None
    return None


def _on_device_app_id(platform, pid):
    if platform == "android":
        if not pid:
            return None
        cmdline = _adb("shell", f"tr '\\0' ' ' < /proc/{pid}/cmdline").strip()
        return cmdline.split(" ")[0] if cmdline else None

    # Read Simulator bundle IDs from Info.plist instead of attaching/detaching Frida while AXBundleLoadQueue dlopens.
    if not IOS_FRIDA_HOST and not IOS_FRIDA_DEVICE:
        return _ios_simulator_app_id(pid)

    session = None
    try:
        if IOS_FRIDA_HOST:
            device = frida.get_device_manager().add_remote_device(IOS_FRIDA_HOST)
            session = device.attach(IOS_FRIDA_TARGET or "Gadget")
        else:
            assert IOS_FRIDA_DEVICE is not None
            device = frida.get_device(IOS_FRIDA_DEVICE, timeout=10)
            session = device.attach(int(pid))
        script = session.create_script(READ_IOS_BUNDLE_ID_JS)
        script.load()
        return script.exports_sync.bundle_id()
    except Exception:
        return None
    finally:
        if session is not None:
            with contextlib.suppress(Exception):
                session.detach()


def _confirm_and_report_device_app(request, platform, expected_bundle_id, pid):
    actual_id = _on_device_app_id(platform, pid)
    if actual_id != expected_bundle_id:
        raise TimeoutException(f"On-device app ID mismatch: test declared '{expected_bundle_id}', but device process reported '{actual_id}'")
    apps = getattr(request.node, "verified_apps", None)
    if apps is None:
        apps = []
        request.node.verified_apps = apps
    if actual_id not in apps:
        apps.append(actual_id)
        capmanager = request.config.pluginmanager.getplugin("capturemanager")
        if capmanager is not None:
            with capmanager.global_and_fixture_disabled():
                print(f"[app={actual_id}] ", end="", flush=True)
        else:
            print(f"[app={actual_id}]", flush=True)


@pytest.fixture
def app_session(request, platform, appium_drivers, active_apps):
    def _launch(app_bundle_id):
        last_error = None
        for attempt in range(1, APP_LAUNCH_RETRIES + 1):
            driver = _driver_with_app_stopped(platform, appium_drivers, active_apps, app_bundle_id)
            try:
                if platform == "android":
                    pid = str(_start_android_app(app_bundle_id))
                    WebDriverWait(driver, APP_LAUNCH_ATTEMPT_TIMEOUT).until(lambda d: bool(d.find_elements(*_start_button(platform, app_bundle_id))))
                else:
                    pid = _launch_ios_app_once(driver, app_bundle_id, APP_LAUNCH_ATTEMPT_TIMEOUT)
                _confirm_and_report_device_app(request, platform, app_bundle_id, pid)
                return driver, pid
            except (TimeoutException, WebDriverException, urllib3.exceptions.HTTPError) as err:
                last_error = err
                if attempt == APP_LAUNCH_RETRIES:
                    break
                # Drop potentially stale driver if Appium/WDA lost responsiveness and retry cleanly.
                try:
                    _stop_apps(driver, platform, app_bundle_id, app_bundle_id)
                except Exception:
                    with contextlib.suppress(Exception):
                        driver.quit()
                    appium_drivers.pop(platform, None)
        pytest.fail(f"Failed to start responsive {app_bundle_id} after {APP_LAUNCH_RETRIES} attempts: {last_error}")

    return _launch


def _ios_simulator_log_command(*args):
    simulator = os.environ.get("DEVICE_UDID") or "booted"
    return ["xcrun", "simctl", "spawn", simulator, "log", *args, "--style", "compact", "--predicate", f'subsystem == "{MASTG_LOG_TAG}"']


def _mastg_messages(lines):
    return [message for line in lines for message in (MASTG_STARTED, MASTG_FINISHED) if line.rstrip().endswith(message)]


def _ios_simulator_mastg_lines(since):
    output = subprocess.run(_ios_simulator_log_command("show", "--start", since), capture_output=True, text=True, timeout=60, check=False).stdout
    return _mastg_messages(output.splitlines())


class _IosSimulatorMastgLog:
    """Streams simulator logs for mastgTest(), falling back to `log show` when the stream has not seen a message yet.

    `log show` alone can lag behind the simulator's log store by minutes.
    """

    def __init__(self):
        # The simulator log clock uses the host Mac's local time.
        self._since = time.strftime("%Y-%m-%d %H:%M:%S")
        self._lines = []
        self._connected = threading.Event()
        self._process = subprocess.Popen(_ios_simulator_log_command("stream"), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
        threading.Thread(target=self._read, daemon=True).start()
        # `log stream` prints a header once connected; if it times out, `log show` still catches messages.
        self._connected.wait(IOS_LOG_STREAM_START_TIMEOUT)

    def _read(self):
        assert self._process.stdout is not None
        for line in self._process.stdout:
            self._connected.set()
            self._lines.append(line)
        self._connected.set()

    def logged(self, message):
        if message in _mastg_messages(list(self._lines)) or message in _ios_simulator_mastg_lines(self._since):
            return True
        time.sleep(IOS_LOG_POLL_INTERVAL)
        return False

    def close(self):
        self._process.terminate()
        try:
            self._process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            self._process.kill()


def _click_start(driver, locator, timeout: float = UI_TIMEOUT):
    for attempt in (1, 2):
        try:
            WebDriverWait(driver, timeout).until(EC.element_to_be_clickable(locator)).click()
            return
        except StaleElementReferenceException:
            if attempt == 2:
                raise


def _tap_ios_simulator_start(driver, locator, log, process=None, chunks=None):
    # The first synthetic tap on a newly activated iOS Simulator scene can be consumed by focus
    # acquisition (systemGestureStateChange=1) without firing the SwiftUI Button action.
    deadline = time.monotonic() + UI_TIMEOUT
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            _fail(f"timed out after {UI_TIMEOUT} s waiting for the tap on Start to arrive: mastgTest() didn't start", chunks)
        try:
            _click_start(driver, locator, timeout=max(1.0, remaining))
        except TimeoutException:
            if time.monotonic() >= deadline:
                _fail(f"timed out after {UI_TIMEOUT} s waiting for the tap on Start to arrive: mastgTest() didn't start", chunks)
            raise
        attempt_deadline = min(deadline, time.monotonic() + IOS_START_TAP_RETRY_TIMEOUT)
        while True:
            if log.logged(MASTG_STARTED):
                return
            if process is not None and process.poll() is not None:
                _fail(f"frooky exited with {process.returncode} while waiting for the tap on Start to arrive: mastgTest() didn't start", chunks)
            if time.monotonic() >= attempt_deadline:
                break


def _run_mastg_test(driver, platform, app_bundle_id, process=None, chunks=None):
    if platform != "android":
        start = _start_button(platform, app_bundle_id)
        if IOS_FRIDA_DEVICE or IOS_FRIDA_HOST:
            # The log of the device can't be read here, so the result on the screen shows that mastgTest() has finished.
            shown_before = _ios_result_shown(driver)
            _click_start(driver, start)
            if shown_before:
                time.sleep(MASTG_RESULT_FALLBACK_WAIT)
            else:
                # An app that ends itself in mastgTest() shows no result, and frooky ends with it.
                _wait_for(lambda: (process is not None and process.poll() is not None) or _ios_result_shown(driver), "mastgTest() to show its result", MASTG_TEST_TIMEOUT, chunks=chunks)
            return
        log = _IosSimulatorMastgLog()
        try:
            _tap_ios_simulator_start(driver, start, log, process, chunks)
            _wait_for(lambda: log.logged(MASTG_FINISHED), "mastgTest() to finish", MASTG_TEST_TIMEOUT, process, chunks)
        finally:
            log.close()
        return
    pid = _android_pid(app_bundle_id)
    if pid is None:
        _fail(f"{app_bundle_id} isn't running", chunks)
    _wait_for_app_window(app_bundle_id, pid, process, chunks)
    runs = _mastg_lines(pid).count(MASTG_STARTED)
    _click_start(driver, _start_button(platform, app_bundle_id))
    _wait_for(lambda: _mastg_lines(pid).count(MASTG_STARTED) > runs, "the tap on Start to arrive: mastgTest() didn't start", UI_TIMEOUT, process, chunks)
    _wait_for(lambda: _mastg_lines(pid).count(MASTG_FINISHED) > runs, "mastgTest() to finish", MASTG_TEST_TIMEOUT, process, chunks)


@pytest.fixture
def mastg_app_run_test(platform):
    def _run(driver, app_bundle_id):
        _run_mastg_test(driver, platform, app_bundle_id)

    return _run


@pytest.fixture
def output_file_path(tmp_path):
    return tmp_path / FROOKY_OUTPUT_NAME


def _start_frooky(args, cwd):
    # Drain stdout/stderr continuously so the pipe never fills and blocks frooky; use read1() because TUI updates use \r.
    process = subprocess.Popen(
        ["frooky", *args],
        cwd=cwd,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        # Force unbuffered stdout since it is a pipe, otherwise ready output sits buffered past FROOKY_READY_TIMEOUT.
        env={**os.environ, "PYTHONUNBUFFERED": "1"},
    )
    chunks = []
    stdout = process.stdout
    assert isinstance(stdout, io.BufferedReader)

    def _pump():
        with (cwd / FROOKY_LOG_NAME).open("a", encoding="utf8") as log:
            for chunk in iter(lambda: stdout.read1(4096), b""):
                text = chunk.decode("utf8", errors="replace")
                chunks.append(text)
                log.write(text)

    pump = threading.Thread(target=_pump, daemon=True)
    pump.start()
    return process, chunks, pump


def _user_script_args(user_scripts):
    return [arg for script in user_scripts for arg in ("-l", str(script))]


def _hooks_resolved(chunks):
    matches = FROOKY_READY_PATTERN.findall("".join(chunks))
    if not matches:
        return False
    hooked, waiting = matches[-1]
    return int(hooked) > 0 or int(waiting or 0) > 0


def _count_events(output_file_path):
    if not output_file_path.is_file():
        return 0
    return sum(1 for _ in _iter_events(output_file_path))


def _fail(message, chunks=None):
    output = f"\n--- frooky output ---\n{''.join(chunks)}" if chunks is not None else ""
    pytest.fail(f"{message}{output}")


def _wait_for_frooky(process, chunks):
    _wait_for(lambda: _hooks_resolved(chunks), "frooky to report 'Hooks ready: <n> hooked' with hooked or waiting hooks", FROOKY_READY_TIMEOUT, process, chunks)


def _wait_for_spawned_app(driver, platform, app_bundle_id, process, chunks):
    if platform == "android":
        pid = _wait_for(lambda: _android_pid(app_bundle_id), f"{app_bundle_id} to run", APP_START_TIMEOUT, process, chunks)
        _wait_for_app_window(app_bundle_id, pid, process, chunks)
    locator = _start_button(platform, app_bundle_id)
    _wait_for(lambda: driver.find_elements(*locator), f"the start screen of {app_bundle_id}", UI_TIMEOUT, process, chunks)


def _stop_frooky(process):
    if process.poll() is not None:
        # Preserve False when called again by _finish_frooky after a kill in run_frooky's finally block.
        return not getattr(process, "killed_by_stop", False)
    process.send_signal(signal.SIGINT)
    try:
        process.wait(timeout=FROOKY_STOP_TIMEOUT)
        return True
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait()
        process.killed_by_stop = True
        return False


def _finish_frooky(process, chunks, pump):
    stopped = _stop_frooky(process)
    pump.join(timeout=FROOKY_STOP_TIMEOUT)
    if not stopped:
        _fail(f"frooky didn't stop within {FROOKY_STOP_TIMEOUT} s of Ctrl+C and was killed", chunks)
    if process.returncode != 0:
        _fail(f"frooky exited with {process.returncode}", chunks)


@pytest.fixture
def run_frooky_until_ready(tmp_path):
    def _run(args, timeout=FROOKY_READY_TIMEOUT):
        process, chunks, pump = _start_frooky(args, tmp_path)
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline and process.poll() is None and not _hooks_resolved(chunks):
            time.sleep(POLL_INTERVAL)
        _stop_frooky(process)
        pump.join(timeout=FROOKY_STOP_TIMEOUT)
        return "".join(chunks), process.returncode

    return _run


@pytest.fixture
def run_frooky_until_app_ends(platform, output_file_path, tmp_path):
    def _run(args, end_app):
        process, chunks, pump = _start_frooky([*_frooky_device_args(platform), "-o", str(output_file_path), *args], tmp_path)
        try:
            _wait_for(lambda: _count_events(output_file_path) >= 1000, "1000 events", FROOKY_READY_TIMEOUT, process, chunks)
            end_app()
            try:
                process.wait(timeout=FROOKY_STOP_TIMEOUT)
            except subprocess.TimeoutExpired:
                _fail("frooky still runs after the app ended", chunks)
        finally:
            _stop_frooky(process)
        pump.join(timeout=FROOKY_STOP_TIMEOUT)
        return "".join(chunks), process.returncode

    return _run


@pytest.fixture
def run_frooky(platform, output_file_path, app_session, tmp_path):
    def _run_frooky(hook_file_yaml, target_app, expect_events=True, user_scripts=(), frooky_args=()):
        app_bundle_id = _app_bundle_id(target_app, platform)
        driver, target_app_pid = app_session(app_bundle_id)

        if isinstance(hook_file_yaml, str):
            # Write raw YAML text so frooky's YAML loader is exercised end to end.
            hook_path = tmp_path / "hooks.yaml"
            hook_path.write_text(hook_file_yaml, encoding="utf8")
            hook_args = [str(hook_path)]
        else:
            hook_args = [str(path) for path in hook_file_yaml]

        args = [*_frooky_device_args(platform), *_frooky_attach_args(platform, target_app_pid), *frooky_args, *_user_script_args(user_scripts), "-o", str(output_file_path), *hook_args]
        process, chunks, pump = _start_frooky(args, tmp_path)
        try:
            _wait_for_frooky(process, chunks)
            _run_mastg_test(driver, platform, app_bundle_id, process, chunks)
        finally:
            _stop_frooky(process)
        _finish_frooky(process, chunks, pump)

        if expect_events and _count_events(output_file_path) == 0:
            _fail(f"no events written to {output_file_path}", chunks)
        return output_file_path

    return _run_frooky


def _tap_start_until_app_ends(driver, locator, process, chunks):
    deadline = time.monotonic() + UI_TIMEOUT
    while time.monotonic() < deadline:
        # The app can end before the driver has answered.
        with contextlib.suppress(WebDriverException):
            driver.find_element(*locator).click()
        if _poll_until(lambda: process.poll() is not None, IOS_START_TAP_RETRY_TIMEOUT):
            return
    _fail(f"the app still runs {UI_TIMEOUT} s after the first tap on Start", chunks)


@pytest.fixture
def run_frooky_until_start_ends_app(platform, output_file_path, app_session, tmp_path):
    def _run(hook_file_yaml, target_app, user_scripts=(), frooky_args=()):
        app_bundle_id = _app_bundle_id(target_app, platform)
        driver, target_app_pid = app_session(app_bundle_id)
        hook_path = tmp_path / "hooks.yaml"
        hook_path.write_text(hook_file_yaml, encoding="utf8")

        args = [*_frooky_device_args(platform), *_frooky_attach_args(platform, target_app_pid), *frooky_args, *_user_script_args(user_scripts), "-o", str(output_file_path), str(hook_path)]
        process, chunks, pump = _start_frooky(args, tmp_path)
        try:
            _wait_for_frooky(process, chunks)
            _tap_start_until_app_ends(driver, _start_button(platform, app_bundle_id), process, chunks)
        finally:
            _stop_frooky(process)
        pump.join(timeout=FROOKY_STOP_TIMEOUT)
        return "".join(chunks), process.returncode

    return _run


# Gadget with "on_load": "wait" holds the app at launch; spawning Gadget lets frooky install its hooks before the app goes on.
@pytest.fixture
def run_frooky_on_waiting_gadget(platform, output_file_path, appium_drivers, active_apps, tmp_path):
    def _run(hook_file_yaml, target_app, user_scripts=(), frooky_args=()):
        app_bundle_id = _app_bundle_id(target_app, platform)
        driver = _driver_with_app_stopped(platform, appium_drivers, active_apps, app_bundle_id)
        hook_path = tmp_path / "hooks.yaml"
        hook_path.write_text(hook_file_yaml, encoding="utf8")
        # Appium's launch waits for the app to be idle, which blocks WebDriverAgent for minutes if the app waits or ends itself.
        response = urllib3.request("POST", f"{IOS_WDA_URL}/wda/apps/launchUnattached", json={"bundleId": app_bundle_id}, timeout=GADGET_CLOSE_TIMEOUT)
        assert response.status == 200, response.data
        _wait_for_frida_host(IOS_FRIDA_HOST)
        args = [*_frooky_device_args(platform), "-f", "re.frida.Gadget", *frooky_args, *_user_script_args(user_scripts), "-o", str(output_file_path), str(hook_path)]
        process, chunks, pump = _start_frooky(args, tmp_path)
        try:
            start = _start_button(platform, app_bundle_id)
            _poll_until(lambda: process.poll() is not None or (_ios_active_app_info(driver).get("bundleId") == app_bundle_id and driver.find_elements(*start)), UI_TIMEOUT)
            if process.poll() is None:
                _run_mastg_test(driver, platform, app_bundle_id, process, chunks)
        finally:
            _stop_frooky(process)
        pump.join(timeout=FROOKY_STOP_TIMEOUT)
        return "".join(chunks), process.returncode

    return _run


@pytest.fixture
def run_frooky_spawn(request, platform, output_file_path, appium_drivers, active_apps, tmp_path):
    def _run_frooky_spawn(hook_file_yaml, target_app, user_scripts=(), press_start=False, frooky_args=()):
        if platform == "ios" and IOS_FRIDA_TARGET:
            pytest.skip(f"spawn (-f) is not supported with a Frida Gadget target (-n {IOS_FRIDA_TARGET})")
        app_bundle_id = _app_bundle_id(target_app, platform)
        driver = _driver_with_app_stopped(platform, appium_drivers, active_apps, app_bundle_id)

        hook_path = tmp_path / "hooks.yaml"
        hook_path.write_text(hook_file_yaml, encoding="utf8")

        process, chunks, pump = _start_frooky([*_frooky_device_args(platform), "-f", app_bundle_id, *frooky_args, *_user_script_args(user_scripts), "-o", str(output_file_path), str(hook_path)], tmp_path)
        try:
            _wait_for_frooky(process, chunks)
            _wait_for_spawned_app(driver, platform, app_bundle_id, process, chunks)
            spawned_pid = str(_android_pid(app_bundle_id) or "") if platform == "android" else _wait_for_ios_pid(driver, app_bundle_id)
            _confirm_and_report_device_app(request, platform, app_bundle_id, spawned_pid)
            if press_start:
                _run_mastg_test(driver, platform, app_bundle_id, process, chunks)
        finally:
            _stop_frooky(process)
        _finish_frooky(process, chunks, pump)

        if _count_events(output_file_path) == 0:
            _fail(f"no events written to {output_file_path}", chunks)
        return output_file_path

    return _run_frooky_spawn


FROOKY_UPDATED_PATTERN = re.compile(r"Updated hooks\.yaml:")

# Secondary hook file for run_frooky_watch(): mastgTest() returns after all its inner calls, acting as a flush barrier.
MASTG_TEST_HOOK = """\
hookCollections:
  - javaClass: org.owasp.mastestapp.MastgTest
    hooks:
      - mastgTest
"""
MASTG_TEST_EVENT = {"javaClass": "org.owasp.mastestapp.MastgTest", "method": "mastgTest"}


class WatchedFrooky:
    def __init__(self, process, chunks, driver, platform, app_bundle_id, hook_path, output_file_path):
        self._process = process
        self._chunks = chunks
        self._driver = driver
        self._platform = platform
        self._app_bundle_id = app_bundle_id
        self._hook_path = hook_path
        self._output_file_path = output_file_path

    def _events(self):
        return list(_iter_events(self._output_file_path)) if self._output_file_path.is_file() else []

    def _runs(self):
        return sum(1 for event in self._events() if _matches_subset_pattern_recursive(event, MASTG_TEST_EVENT))

    def click_start_and_collect(self, expected_event):
        offset = len(self._events())
        runs = self._runs()
        _run_mastg_test(self._driver, self._platform, self._app_bundle_id, self._process, self._chunks)
        _wait_for(lambda: self._runs() > runs, "the event of mastgTest()", MASTG_TEST_TIMEOUT, self._process, self._chunks)
        return [event for event in self._events()[offset:] if _matches_subset_pattern_recursive(event, expected_event)]

    def update_hook_file(self, hook_file_yaml):
        applied = len(FROOKY_UPDATED_PATTERN.findall("".join(self._chunks)))
        self._hook_path.write_text(hook_file_yaml, encoding="utf8")
        _wait_for(
            lambda: len(FROOKY_UPDATED_PATTERN.findall("".join(self._chunks))) > applied,
            "frooky to apply the changed hook file",
            FROOKY_READY_TIMEOUT,
            self._process,
            self._chunks,
        )


@pytest.fixture
def run_frooky_watch(platform, output_file_path, app_session, tmp_path):
    processes = []

    def _run_frooky_watch(hook_file_yaml, target_app):
        app_bundle_id = _app_bundle_id(target_app)
        driver, target_app_pid = app_session(app_bundle_id)
        hook_path = tmp_path / "hooks.yaml"
        hook_path.write_text(hook_file_yaml, encoding="utf8")
        mastg_test_hook_path = tmp_path / "mastg_test.yaml"
        mastg_test_hook_path.write_text(MASTG_TEST_HOOK, encoding="utf8")

        # Pass -v so the agent logs the info-level "Updated hooks.yaml: ..." summary.
        args = [*_frooky_device_args(platform), "-w", "-v", "-p", str(target_app_pid), "-o", str(output_file_path), str(hook_path), str(mastg_test_hook_path)]
        process, chunks, _ = _start_frooky(args, tmp_path)
        processes.append(process)
        _wait_for_frooky(process, chunks)
        return WatchedFrooky(process, chunks, driver, platform, app_bundle_id, hook_path, output_file_path)

    yield _run_frooky_watch

    for process in processes:
        _stop_frooky(process)


@pytest.fixture
def check_example_configs(platform, app_session):
    def _check(paths, target_app, *, base_dir=None, press_start_before=False):
        app_bundle_id = _app_bundle_id(target_app, platform)
        driver, target_app_pid = app_session(app_bundle_id)
        if press_start_before:
            _run_mastg_test(driver, platform, app_bundle_id)

        if platform == "android":
            device = frida.get_device(ANDROID_SERIAL, timeout=10) if ANDROID_SERIAL else frida.get_usb_device(timeout=10)
            session = device.attach(int(target_app_pid))
        elif IOS_FRIDA_HOST:
            device = frida.get_device_manager().add_remote_device(IOS_FRIDA_HOST)
            session = device.attach(IOS_FRIDA_TARGET or "Gadget")
        elif IOS_FRIDA_DEVICE:
            device = frida.get_device(IOS_FRIDA_DEVICE, timeout=10)
            session = device.attach(int(target_app_pid))
        else:
            device = frida.get_local_device()
            session = device.attach(int(target_app_pid))

        script_source = (files("frooky") / "agent" / "dist" / f"agent-{platform}.js").read_text(encoding="utf-8")
        config_ids = [path.relative_to(base_dir).as_posix() if base_dir else path.name for path in paths]
        script = None
        try:
            script = session.create_script(script_source)
            script.load()
            script.exports_sync.init_frooky_agent("warn", False)
            return script.exports_sync.check_frooky_configs(load_hook_configs(paths), config_ids)
        finally:
            if script is not None:
                with contextlib.suppress(Exception):
                    script.exports_sync.prepare_detach()
                with contextlib.suppress(Exception):
                    script.unload()
            with contextlib.suppress(Exception):
                session.detach()

    return _check
