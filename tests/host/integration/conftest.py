"""Shared fixtures for Android/iOS integration tests."""

import json
import os
import re
import signal
import socket
import subprocess
import threading
import time

import frida
import pytest
import urllib3
from appium import webdriver
from appium.options.android import UiAutomator2Options
from appium.options.ios import XCUITestOptions
from appium.webdriver.common.appiumby import AppiumBy
from selenium.common.exceptions import WebDriverException
from selenium.webdriver.support import expected_conditions as EC
from selenium.webdriver.support.ui import WebDriverWait

APPIUM_URL = os.environ.get("APPIUM_URL", "http://127.0.0.1:4723")

# on Linux devcontainers, APPIUM_URL is typically reached through a socat relay on the host
# (see .devcontainer/host-services.sh) rather than a direct loopback connection, so a
# session request can occasionally hit a transient connection drop under repeated test churn.
NEW_SESSION_RETRIES = 3
NEW_SESSION_RETRY_DELAY = 2
# the Android device under test, as adb and frida name it; unset means the only USB device (`-U`)
ANDROID_SERIAL = os.environ.get("ANDROID_SERIAL")
# the iOS device under test as Frida names it (its UDID); unset means an app of the iOS Simulator, which runs on the
# local device of this Mac
IOS_FRIDA_DEVICE = os.environ.get("IOS_FRIDA_DEVICE")
# remote Frida host for iOS, e.g. `192.168.86.209:27042` or `host.docker.internal:27042` (network Frida Gadget)
IOS_FRIDA_HOST = os.environ.get("IOS_FRIDA_HOST")
# process name to attach to on iOS instead of `-p <pid>` (e.g. `Gadget` for a non-rooted app with embedded Gadget)
IOS_FRIDA_TARGET = os.environ.get("IOS_FRIDA_TARGET")
# optional bundle ID override when the installed iOS app uses a different bundle ID than `value_passing.frooky.target.app`
IOS_APP_BUNDLE_ID = os.environ.get("IOS_APP_BUNDLE_ID")
# DerivedData of a WebDriverAgent built before the tests, e.g. by .github/scripts/ios/build-webdriveragent.sh, which
# the iOS sessions start without building; unset means the first session builds it, which can take minutes
WDA_DERIVED_DATA_PATH = os.environ.get("WDA_DERIVED_DATA_PATH")

# Every wait ends as soon as the state it waits for is reached: the app runs and has the focus, frooky reports its hooks
# ready, mastgTest() logged that it started and finished. The timeouts in seconds only decide how soon a hang fails
# the test, so a slow device makes a test take longer, never fail.
APP_START_TIMEOUT = 120
UI_TIMEOUT = 60
NEW_COMMAND_TIMEOUT = 600

FROOKY_READY_TIMEOUT = 120
# how long mastgTest() may run once it started
MASTG_TEST_TIMEOUT = 120
# how often the waits check their condition
POLL_INTERVAL = 0.1
# above frooky's own limit for detaching (DETACH_TIMEOUT_SECONDS), after which it stops without the agent
FROOKY_STOP_TIMEOUT = 30
# how long to let mastgTest() run on an iOS device, whose log the tests don't read
MASTG_RESULT_FALLBACK_WAIT = 10

MAIN_ACTIVITY = "org.owasp.mastestapp.MainActivity"
# the logcat tag and lines of mastgTest() in the Android target apps (TEST_LOG_TAG in MastgTest.kt)
MASTG_LOG_TAG = "frooky-target"
# how often to read the iOS Simulator's log store while waiting for mastgTest(), in seconds
IOS_LOG_POLL_INTERVAL = 1
# how long `log stream` may take to connect to the iOS Simulator's log before the tap on Start, in seconds
IOS_LOG_STREAM_START_TIMEOUT = 10
MASTG_STARTED = "mastgTest started"
MASTG_FINISHED = "mastgTest finished"

FROOKY_OUTPUT_NAME = "output.json"
# frooky's own output (stdout and stderr) in the test's temporary directory, whose last lines a failed test reports
FROOKY_LOG_NAME = "frooky.log"
FROOKY_LOG_LINES = 300

# screenshots and crash logs of failed tests, relative to the repository root
FAILURE_DIR = "test-failures"

# if this pattern appears on stdout, frooky resolved all hooks and is ready; waiting hooks are installed when
# their class or module loads, e.g. after pressing "Start"
FROOKY_READY_PATTERN = re.compile(r"Hooks ready:\s*(\d+) hooked(?:, (\d+) waiting)?")


def _adb(*args):
    """Output of an adb command on the device under test, empty if adb fails."""
    serial = ["-s", ANDROID_SERIAL] if ANDROID_SERIAL else []
    try:
        return subprocess.run(["adb", *serial, *args], capture_output=True, text=True, timeout=30, check=False).stdout
    except (OSError, subprocess.SubprocessError):
        return ""


def _android_pid(app_bundle_id):
    """PID of the app's process, None if it doesn't run."""
    pid = _adb("shell", "pidof", app_bundle_id).strip().split(" ")[0]
    return int(pid) if pid.isdigit() else None


def _focused_window():
    """The window with input focus and the PID of its process, e.g. `("pkg/org.owasp.mastestapp.MainActivity", 1234)`,
    or `("Application Not Responding: com.android.systemui", 731)` for a system dialog. (None, None) without one."""
    lines = _adb("shell", "dumpsys", "window").splitlines()
    # e.g. `mCurrentFocus=Window{f1884e3 u0 pkg/org.owasp.mastestapp.MainActivity}`
    focus = next((match for line in lines if (match := re.search(r"mCurrentFocus=Window\{(\w+) u\d+ (.*)\}", line))), None)
    if focus is None:
        return None, None
    token, name = focus.groups()
    # the window's entry, e.g. `Window #9 Window{f1884e3 u0 ...}:`, is followed by `mSession=Session{8c2a0b5 6366:u0a10190}`
    start = next((i for i, line in enumerate(lines) if re.match(rf"\s*Window #\d+ Window\{{{token} ", line)), None)
    if start is not None:
        for line in lines[start + 1 :]:
            if session := re.search(r"mSession=Session\{\w+ (\d+):", line):
                return name, int(session.group(1))
            if re.match(r"\s*Window #\d+ ", line):
                break
    return name, None


def _mastg_lines(pid):
    """What mastgTest() of the app's process `pid` logged so far, e.g. `["mastgTest started", "mastgTest finished"]`."""
    output = _adb("logcat", "-d", "-v", "raw", f"--pid={pid}", "-s", f"{MASTG_LOG_TAG}:I")
    return [line.strip() for line in output.splitlines() if line.strip() in (MASTG_STARTED, MASTG_FINISHED)]


def _wait_for(condition, what, timeout, process=None, chunks=None):
    """Waits until `condition()` returns a truthy value and returns it. Fails right away when frooky (`process`) exits,
    and after `timeout` seconds, which only detects a hang."""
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
    """Waits until the main activity of the app's process `pid` has the input focus, so a tap goes to it. Fails right
    away when the process is gone or a system dialog has the focus, e.g. `Application Not Responding`."""
    expected = f"{app_bundle_id}/{MAIN_ACTIVITY}"

    def focused():
        if _android_pid(app_bundle_id) != pid:
            _fail(f"{app_bundle_id} (PID {pid}) is no longer running", chunks)
        name, window_pid = _focused_window()
        if name and ("Not Responding" in name or "Application Error" in name):
            _fail(f"a system dialog has the focus instead of {app_bundle_id}: {name}", chunks)
        return name == expected and window_pid == pid

    _wait_for(focused, f"{expected} (PID {pid}) to have the focus", APP_START_TIMEOUT, process, chunks)


def _start_android_app(app_bundle_id):
    """Starts the app's main activity in a new process and returns its PID once its window has the focus. `am start -W`
    returns once the activity has drawn its first frame."""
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


@pytest.fixture
def start_android_app():
    """Starts an Android app in a new process and returns its PID once its main activity has the focus."""
    return _start_android_app


@pytest.fixture(scope="session", autouse=True)
def clear_crash_log():
    """Start with an empty crash log, so a failed test only reports crashes of this session."""
    _adb("logcat", "-b", "crash", "-c")


def _record_failure(item, report):
    """Saves what the device shows and its crash log, which tell a slow app from a crashed or covered one."""
    directory = item.config.rootpath / FAILURE_DIR
    directory.mkdir(exist_ok=True)
    name = re.sub(r"[^\w.-]+", "_", item.name)

    driver = item.funcargs.get("appium_drivers", {}).get("android")
    if driver is not None:
        try:
            driver.get_screenshot_as_file(str(directory / f"{name}.png"))
        except (WebDriverException, urllib3.exceptions.HTTPError):
            pass

    # e.g. `mCurrentFocus=Window{... Application Not Responding: value_passing_java.frooky.target.app}`
    focus = "\n".join(line.strip() for line in _adb("shell", "dumpsys", "window").splitlines() if "mCurrentFocus" in line)
    if focus:
        report.sections.append(("device focus", focus))

    crashes = _adb("logcat", "-d", "-b", "crash")
    if crashes.strip():
        (directory / f"{name}.crash.txt").write_text(crashes)
        report.sections.append(("device crash log", crashes))
        # the next failed test reports only the crashes since this one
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
    """Saves what the simulator shows and, for a hung app, where its threads wait (`sample`) and what it logged."""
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

    # the apps of the simulator are processes of this Mac
    if pid:
        sample = directory / f"{name}.sample.txt"
        subprocess.run(["sample", str(pid), "2", "-file", str(sample)], capture_output=True, timeout=60, check=False)
        if sample.is_file():
            # the main thread's stack comes first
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
    """The last lines frooky wrote in the test, e.g. its warnings about skipped hooks, each redrawn line of its status
    screen only as it was last drawn."""
    log = tmp_path / FROOKY_LOG_NAME
    if not log.is_file():
        return ""
    text = log.read_bytes().decode("utf8", errors="replace")
    lines = [next((part for part in reversed(line.split("\r")) if part.strip()), "") for line in text.split("\n")]
    return "\n".join([line for line in lines if line][-FROOKY_LOG_LINES:])


@pytest.hookimpl(wrapper=True)
def pytest_runtest_makereport(item, call):
    report = yield
    if report.failed and report.when in ("setup", "call"):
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
    """
    Check if pattern is a subset of event structure.
    - For dicts: pattern keys must exist in event with matching values
    - For lists: pattern and target must have same length, each element must match
    - For primitives: must be equal
    """
    if isinstance(pattern, dict):
        if not isinstance(event, dict):
            return False
        return all(key in event and _matches_subset_pattern_recursive(event[key], value) for key, value in pattern.items())
    if isinstance(pattern, list):
        if not isinstance(event, list) or len(pattern) != len(event):
            return False
        return all(_matches_subset_pattern_recursive(item, expected) for item, expected in zip(event, pattern))
    return event == pattern


def _iter_events(output_file_path):
    """Yields every event written to output.json, which is NDJSON: one event object per line."""
    with open(output_file_path, "r", encoding="utf8") as handle:
        for line in handle:
            try:
                entry = json.loads(line)
            except json.JSONDecodeError:
                continue
            yield entry


@pytest.fixture
def count_matched_events(output_file_path):
    """Factory fixture to count events in output.json matching the given pattern."""

    def _count_matched_events(expected_event):
        return sum(1 for event in _iter_events(output_file_path) if _matches_subset_pattern_recursive(event, expected_event))

    return _count_matched_events


@pytest.fixture
def find_matched_events(output_file_path):
    """Factory fixture returning the actual events in output.json matching the given pattern.

    Use this over count_matched_events when a test needs to inspect decoded values rather than
    just confirm a hook fired.
    """

    def _find_matched_events(expected_event):
        return [event for event in _iter_events(output_file_path) if _matches_subset_pattern_recursive(event, expected_event)]

    return _find_matched_events


@pytest.fixture(params=["android", "ios"])
def platform(request):
    """Platform to test against."""
    return request.param


def _app_bundle_id(target_app, platform=None):
    """e.g. `value-passing-java` -> `value_passing_java.frooky.target.app`"""
    if platform == "ios" and IOS_APP_BUNDLE_ID and target_app == "value-passing":
        return IOS_APP_BUNDLE_ID
    return f"{target_app.replace('-', '_')}.frooky.target.app"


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


def _wait_for_frida_host(address, timeout=APP_START_TIMEOUT):
    host, port_s = address.rsplit(":", 1) if ":" in address else (address, "27042")
    port = int(port_s)

    def reachable():
        try:
            with socket.create_connection((host, port), timeout=1):
                return True
        except OSError:
            return False

    _wait_for(reachable, f"Frida Gadget at {host}:{port} to accept connections", timeout)


@pytest.fixture
def frooky_device_args(platform):
    """frooky's device selection for the device under test, e.g. `["-D", "emulator-5554"]`."""
    return _frooky_device_args(platform)


@pytest.fixture
def frida_device():
    """The Android device under test."""
    return frida.get_device(ANDROID_SERIAL, timeout=10) if ANDROID_SERIAL else frida.get_usb_device(timeout=10)


def _simulator_window_open():
    """Whether the Simulator app runs, which shows the booted simulators in a window."""
    return subprocess.run(["pgrep", "-f", "Simulator.app/Contents/MacOS/Simulator"], capture_output=True, check=False).returncode == 0


def _build_options(platform, app_bundle_id):
    if platform == "android":
        options = UiAutomator2Options()
        options.app_package = app_bundle_id
        options.app_activity = MAIN_ACTIVITY
    else:
        options = XCUITestOptions()
        options.bundle_id = app_bundle_id
        # Appium restarts a simulator booted without a window (`simctl boot`, as in CI) to show it, which can outlast its
        # boot timeout; headless, it uses the simulator as it is. Headless would close an open window.
        if not IOS_FRIDA_DEVICE and not IOS_FRIDA_HOST and not _simulator_window_open():
            options.set_capability("appium:isHeadless", True)
        if WDA_DERIVED_DATA_PATH:
            options.set_capability("appium:usePrebuiltWDA", True)
            options.set_capability("appium:derivedDataPath", WDA_DERIVED_DATA_PATH)
            # in ms; the first start installs the runner in a freshly booted simulator
            options.set_capability("appium:wdaLaunchTimeout", 120_000)

    options.no_reset = True
    # the tests start the app themselves, through Appium (activate_app) or frooky (-f)
    options.set_capability("appium:autoLaunch", False)
    options.new_command_timeout = NEW_COMMAND_TIMEOUT
    if udid := os.environ.get("DEVICE_UDID") or (ANDROID_SERIAL if platform == "android" else None):
        options.udid = udid
    return options


def _start_button(platform, app_bundle_id=None):
    if platform != "android":
        return (AppiumBy.ACCESSIBILITY_ID, "Start")
    if app_bundle_id:
        return (AppiumBy.XPATH, f'//*[@package="{app_bundle_id}" and contains(@text, "Start")]')
    return (AppiumBy.XPATH, '//*[contains(@text, "Start")]')


def _wait_for_ios_pid(driver, app_bundle_id):
    """The PID of the launched iOS app, once Appium reports it as the active app."""

    def pid():
        info = driver.execute_script("mobile: activeAppInfo") or {}
        return str(info["pid"]) if info.get("bundleId") == app_bundle_id else ""

    return _wait_for(pid, f"the PID of {app_bundle_id}", APP_START_TIMEOUT)


def _new_session(options):
    """Creates an Appium session, retrying on a transient connection failure to APPIUM_URL."""
    for attempt in range(1, NEW_SESSION_RETRIES + 1):
        try:
            return webdriver.Remote(APPIUM_URL, options=options)
        except urllib3.exceptions.MaxRetryError:
            if attempt == NEW_SESSION_RETRIES:
                raise
            time.sleep(NEW_SESSION_RETRY_DELAY)


@pytest.fixture(scope="session")
def appium_drivers():
    """One Appium session per platform, shared by all tests: starting UiAutomator2 per test is slow."""
    drivers = {}
    yield drivers
    for driver in drivers.values():
        driver.quit()


@pytest.fixture(scope="session")
def active_apps():
    """Last launched bundle ID per platform, so switching target apps stops the previous one."""
    return {}


def _stop_apps(driver, platform, previous_app, app_bundle_id):
    apps = [app for app in (previous_app, app_bundle_id) if app]
    for app in dict.fromkeys(apps):
        driver.terminate_app(app)
        if platform == "android":
            _wait_for(lambda app=app: _android_pid(app) is None, f"{app} to stop", APP_START_TIMEOUT)


def _driver_with_app_stopped(platform, appium_drivers, active_apps, app_bundle_id):
    """The shared Appium session, with app_bundle_id and the previous test's app stopped and nothing launched.

    A fresh process per test: an app left stuck by a failed run (e.g. frooky killed while detaching)
    otherwise times out every following attach."""
    previous_app = active_apps.get(platform)
    driver = appium_drivers.get(platform)
    if driver is not None:
        try:
            _stop_apps(driver, platform, previous_app, app_bundle_id)
        except WebDriverException:
            # the session is gone, e.g. after a UiAutomator2 crash
            appium_drivers.pop(platform)
            driver = None
    if driver is None:
        driver = appium_drivers[platform] = _new_session(_build_options(platform, app_bundle_id))
        _stop_apps(driver, platform, previous_app, app_bundle_id)
    active_apps[platform] = app_bundle_id
    return driver


@pytest.fixture
def app_session(platform, appium_drivers, active_apps):
    """Launch a fresh process of the target app and hand out a driver bound to it."""

    def _launch(app_bundle_id):
        driver = _driver_with_app_stopped(platform, appium_drivers, active_apps, app_bundle_id)
        if platform == "android":
            pid = str(_start_android_app(app_bundle_id))
        else:
            driver.activate_app(app_bundle_id)
            if IOS_FRIDA_HOST:
                _wait_for_frida_host(IOS_FRIDA_HOST)
                pid = ""
            else:
                pid = _wait_for_ios_pid(driver, app_bundle_id)
        # the start screen of this process, so attaching doesn't hit the app's start-up
        WebDriverWait(driver, UI_TIMEOUT).until(lambda d: bool(d.find_elements(*_start_button(platform, app_bundle_id))))
        return driver, pid

    return _launch


def _ios_simulator_log_command(*args):
    simulator = os.environ.get("DEVICE_UDID") or "booted"
    return ["xcrun", "simctl", "spawn", simulator, "log", *args, "--style", "compact", "--predicate", f'subsystem == "{MASTG_LOG_TAG}"']


def _mastg_messages(lines):
    """The lines of mastgTest() among the lines of `log`, e.g. `["mastgTest started"]`."""
    return [message for line in lines for message in (MASTG_STARTED, MASTG_FINISHED) if line.rstrip().endswith(message)]


def _ios_simulator_mastg_lines(since):
    """What mastgTest() of the iOS target app logged (subsystem MASTG_LOG_TAG) in the simulator under test since
    `since` (`YYYY-MM-DD HH:MM:SS`), as stored in the simulator's log store."""
    output = subprocess.run(_ios_simulator_log_command("show", "--start", since), capture_output=True, text=True, timeout=60, check=False).stdout
    return _mastg_messages(output.splitlines())


class _IosSimulatorMastgLog:
    """What mastgTest() of the iOS target app logs in the simulator under test from now on. `log stream` reads the
    messages as they are logged; `log show` reads the log store, which sometimes lacks them for minutes, and is only
    read when the stream hasn't had a message yet."""

    def __init__(self):
        # the log's clock is this Mac's, in local time
        self._since = time.strftime("%Y-%m-%d %H:%M:%S")
        self._lines = []
        self._connected = threading.Event()
        self._process = subprocess.Popen(_ios_simulator_log_command("stream"), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
        threading.Thread(target=self._read, daemon=True).start()
        # `log stream` prints a header once it is connected; without one, `log show` still finds the messages
        self._connected.wait(IOS_LOG_STREAM_START_TIMEOUT)

    def _read(self):
        for line in self._process.stdout:
            self._connected.set()
            self._lines.append(line)
        self._connected.set()

    def logged(self, message):
        if message in _mastg_messages(list(self._lines)) or message in _ios_simulator_mastg_lines(self._since):
            return True
        # each `log show` reads the simulator's log store
        time.sleep(IOS_LOG_POLL_INTERVAL)
        return False

    def close(self):
        self._process.terminate()
        try:
            self._process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            self._process.kill()


def _run_mastg_test(driver, platform, app_bundle_id, process=None, chunks=None):
    """Presses "Start" and waits until mastgTest() has made all its calls: it waits for the lines mastgTest() logs,
    which show that the tap arrived and that it finished. On an iOS device, whose log isn't read, it waits
    MASTG_RESULT_FALLBACK_WAIT seconds instead."""
    if platform != "android":
        start = _start_button(platform, app_bundle_id)
        if IOS_FRIDA_DEVICE or IOS_FRIDA_HOST:
            WebDriverWait(driver, UI_TIMEOUT).until(EC.element_to_be_clickable(start)).click()
            time.sleep(MASTG_RESULT_FALLBACK_WAIT)
            return
        button = WebDriverWait(driver, UI_TIMEOUT).until(EC.element_to_be_clickable(start))
        log = _IosSimulatorMastgLog()
        try:
            button.click()
            _wait_for(lambda: log.logged(MASTG_STARTED), "the tap on Start to arrive: mastgTest() didn't start", UI_TIMEOUT, process, chunks)
            _wait_for(lambda: log.logged(MASTG_FINISHED), "mastgTest() to finish", MASTG_TEST_TIMEOUT, process, chunks)
        finally:
            log.close()
        return
    pid = _android_pid(app_bundle_id)
    if pid is None:
        _fail(f"{app_bundle_id} isn't running", chunks)
    _wait_for_app_window(app_bundle_id, pid, process, chunks)
    runs = _mastg_lines(pid).count(MASTG_STARTED)
    WebDriverWait(driver, UI_TIMEOUT).until(EC.element_to_be_clickable(_start_button(platform, app_bundle_id))).click()
    _wait_for(lambda: _mastg_lines(pid).count(MASTG_STARTED) > runs, "the tap on Start to arrive: mastgTest() didn't start", UI_TIMEOUT, process, chunks)
    _wait_for(lambda: _mastg_lines(pid).count(MASTG_FINISHED) > runs, "mastgTest() to finish", MASTG_TEST_TIMEOUT, process, chunks)


@pytest.fixture
def mastg_app_run_test(platform):
    """Presses "Start" and returns once mastgTest() has made all its calls, see _run_mastg_test()."""

    def _run(driver, app_bundle_id):
        _run_mastg_test(driver, platform, app_bundle_id)

    return _run


@pytest.fixture
def output_file_path(tmp_path):
    """Path of the output.json frooky writes (`-o`): in the test's own temporary directory, so test runs on several
    devices at once don't share it. pytest keeps the directories of the last runs for inspection."""
    return tmp_path / FROOKY_OUTPUT_NAME


def _start_frooky(args, cwd):
    """Starts frooky with args and returns the process, the list its output accumulates in and the thread reading it.

    stderr goes into the same pipe, and the thread reads it continuously: the status screen is redrawn all the time,
    and a pipe nobody reads fills up and blocks frooky. read1() is used since the TUI updates with carriage returns
    instead of newlines."""
    process = subprocess.Popen(
        ["frooky", *args],
        cwd=cwd,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        # stdout isn't a TTY here, so Python fully block-buffers frooky's own output by default: it would sit
        # unflushed until the process exits, well past FROOKY_READY_TIMEOUT
        env={**os.environ, "PYTHONUNBUFFERED": "1"},
    )
    chunks = []

    def _pump():
        with (cwd / FROOKY_LOG_NAME).open("a", encoding="utf8") as log:
            for chunk in iter(lambda: process.stdout.read1(4096), b""):
                text = chunk.decode("utf8", errors="replace")
                chunks.append(text)
                log.write(text)

    pump = threading.Thread(target=_pump, daemon=True)
    pump.start()
    return process, chunks, pump


def _hooks_resolved(chunks):
    matches = FROOKY_READY_PATTERN.findall("".join(chunks))
    if not matches:
        return False
    hooked, waiting = matches[-1]
    return int(hooked) > 0 or int(waiting or 0) > 0


def _count_events(output_file_path):
    if not output_file_path.is_file():
        return 0
    count = 0
    for line in output_file_path.read_text(encoding="utf8", errors="replace").splitlines():
        try:
            json.loads(line)
        except json.JSONDecodeError:
            continue
        count += 1
    return count


def _fail(message, chunks=None):
    output = f"\n--- frooky output ---\n{''.join(chunks)}" if chunks is not None else ""
    pytest.fail(f"{message}{output}")


def _wait_for_frooky(process, chunks):
    _wait_for(lambda: _hooks_resolved(chunks), "frooky to report 'Hooks ready: <n> hooked' with hooked or waiting hooks", FROOKY_READY_TIMEOUT, process, chunks)


def _wait_for_spawned_app(driver, platform, app_bundle_id, process, chunks):
    """Waits until the app frooky spawned shows its start screen, i.e. it has run its start-up."""
    if platform == "android":
        pid = _wait_for(lambda: _android_pid(app_bundle_id), f"{app_bundle_id} to run", APP_START_TIMEOUT, process, chunks)
        _wait_for_app_window(app_bundle_id, pid, process, chunks)
    locator = _start_button(platform, app_bundle_id)
    _wait_for(lambda: driver.find_elements(*locator), f"the start screen of {app_bundle_id}", UI_TIMEOUT, process, chunks)


def _stop_frooky(process):
    """SIGINT, like Ctrl+C: frooky has the agent send its queued events, writes them and exits. True if it exited
    on its own, False if it had to be killed, e.g. because the app hangs."""
    if process.poll() is not None:
        # also when called again after killing it, e.g. by _finish_frooky after the `finally:` of run_frooky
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
    """Stops frooky and fails unless it stopped cleanly: only then has it written every event."""
    stopped = _stop_frooky(process)
    pump.join(timeout=FROOKY_STOP_TIMEOUT)
    if not stopped:
        _fail(f"frooky didn't stop within {FROOKY_STOP_TIMEOUT} s of Ctrl+C and was killed", chunks)
    if process.returncode != 0:
        _fail(f"frooky exited with {process.returncode}", chunks)


@pytest.fixture
def run_frooky_until_ready(tmp_path):
    """Runs frooky with CLI arguments in the test's temporary directory until it reports its hooks ready or exits,
    stops it like _stop_frooky and returns its output (stdout and stderr) and exit code."""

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
def run_frooky(platform, output_file_path, app_session, tmp_path):
    def _run_frooky(hook_file_yaml, target_app, expect_events=True):
        """Launch target_app, attach frooky with hook_file_yaml, press Start and wait until mastgTest() has made all its
        calls, then stop frooky, which writes every event before it exits.

        expect_events=False is for a hook file that legitimately records nothing, e.g. a callerFilter that matches
        nothing."""
        app_bundle_id = _app_bundle_id(target_app, platform)
        driver, target_app_pid = app_session(app_bundle_id)

        # written as real YAML text (not json.dumps'd) so frooky's own yaml.safe_load path is
        # exercised end to end, not just its JSON-is-a-subset-of-YAML fallback.
        hook_path = tmp_path / "hooks.yaml"
        hook_path.write_text(hook_file_yaml, encoding="utf8")

        process, chunks, pump = _start_frooky([*_frooky_device_args(platform), *_frooky_attach_args(platform, target_app_pid), "-o", str(output_file_path), str(hook_path)], tmp_path)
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


@pytest.fixture
def run_frooky_spawn(platform, output_file_path, appium_drivers, active_apps, tmp_path):
    def _run_frooky_spawn(hook_file_yaml, target_app, user_scripts=(), press_start=False):
        """Let frooky spawn target_app (-f) with hook_file_yaml, wait until the app shows its start screen, then stop
        frooky, which writes every event of the app's start-up before it exits.

        Without `press_start`, no UI is triggered: this is for hooks on code that runs while the app starts. With it,
        "Start" is pressed and mastgTest() runs, as in run_frooky. `user_scripts` are paths of Frida scripts loaded
        with -l before the agent."""
        if platform == "ios" and IOS_FRIDA_TARGET:
            pytest.skip(f"spawn (-f) is not supported with a Frida Gadget target (-n {IOS_FRIDA_TARGET})")
        app_bundle_id = _app_bundle_id(target_app, platform)
        # frooky starts the app, so it must not run yet
        driver = _driver_with_app_stopped(platform, appium_drivers, active_apps, app_bundle_id)

        hook_path = tmp_path / "hooks.yaml"
        hook_path.write_text(hook_file_yaml, encoding="utf8")

        user_script_args = [arg for script in user_scripts for arg in ("-l", str(script))]
        process, chunks, pump = _start_frooky([*_frooky_device_args(platform), "-f", app_bundle_id, *user_script_args, "-o", str(output_file_path), str(hook_path)], tmp_path)
        try:
            _wait_for_frooky(process, chunks)
            _wait_for_spawned_app(driver, platform, app_bundle_id, process, chunks)
            if press_start:
                _run_mastg_test(driver, platform, app_bundle_id, process, chunks)
        finally:
            _stop_frooky(process)
        _finish_frooky(process, chunks, pump)

        if _count_events(output_file_path) == 0:
            _fail(f"no events written to {output_file_path}", chunks)
        return output_file_path

    return _run_frooky_spawn


# frooky logs e.g. `Updated hooks.yaml: 1 removed, 2 unchanged` once a changed hook file is applied (-w)
FROOKY_UPDATED_PATTERN = re.compile(r"Updated hooks\.yaml:")

# A second hook file of run_frooky_watch(): the event of mastgTest() comes after the events of every call it made, so
# once it is written, so are they
MASTG_TEST_HOOK = """\
hookCollections:
  - javaClass: org.owasp.mastestapp.MastgTest
    hooks:
      - mastgTest
"""
MASTG_TEST_EVENT = {"javaClass": "org.owasp.mastestapp.MastgTest", "method": "mastgTest"}


class WatchedFrooky:
    """A frooky process started with `-w`, whose hook file can be changed while it runs."""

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
        """Press Start and return the events of this run only that match expected_event."""
        offset = len(self._events())
        runs = self._runs()
        _run_mastg_test(self._driver, self._platform, self._app_bundle_id, self._process, self._chunks)
        _wait_for(lambda: self._runs() > runs, "the event of mastgTest()", MASTG_TEST_TIMEOUT, self._process, self._chunks)
        return [event for event in self._events()[offset:] if _matches_subset_pattern_recursive(event, expected_event)]

    def update_hook_file(self, hook_file_yaml):
        """Rewrite the hook file and wait until frooky applied it."""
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
    """Like run_frooky, but starts frooky with `-w` and hands out a WatchedFrooky for the test to drive. A second hook
    file hooks mastgTest(), see MASTG_TEST_HOOK. frooky is stopped after the test."""
    processes = []

    def _run_frooky_watch(hook_file_yaml, target_app):
        app_bundle_id = _app_bundle_id(target_app)
        driver, target_app_pid = app_session(app_bundle_id)
        hook_path = tmp_path / "hooks.yaml"
        hook_path.write_text(hook_file_yaml, encoding="utf8")
        mastg_test_hook_path = tmp_path / "mastg_test.yaml"
        mastg_test_hook_path.write_text(MASTG_TEST_HOOK, encoding="utf8")

        # -v: the agent's `Updated hooks.yaml: ...` summary is an info log
        args = [*_frooky_device_args(platform), "-w", "-v", "-p", str(target_app_pid), "-o", str(output_file_path), str(hook_path), str(mastg_test_hook_path)]
        process, chunks, _ = _start_frooky(args, tmp_path)
        processes.append(process)
        _wait_for_frooky(process, chunks)
        return WatchedFrooky(process, chunks, driver, platform, app_bundle_id, hook_path, output_file_path)

    yield _run_frooky_watch

    for process in processes:
        _stop_frooky(process)
