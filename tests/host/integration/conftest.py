"""Shared fixtures for Android/iOS integration tests."""

import json
import os
import re
import signal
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
from selenium.common.exceptions import StaleElementReferenceException, WebDriverException
from selenium.webdriver.support import expected_conditions as EC
from selenium.webdriver.support.ui import WebDriverWait

APPIUM_URL = os.environ.get("APPIUM_URL", "http://127.0.0.1:4723")

# on Linux devcontainers, APPIUM_URL is typically reached through a socat relay on the host
# (see .devcontainer/host-services-start.sh) rather than a direct loopback connection, so a
# session request can occasionally hit a transient connection drop under repeated test churn.
NEW_SESSION_RETRIES = 3
NEW_SESSION_RETRY_DELAY = 2
FRIDA_HOST = os.environ.get("FRIDA_HOST", "127.0.0.1:27042")
# the Android device under test, as adb and frida name it; unset means the only USB device (`-U`)
ANDROID_SERIAL = os.environ.get("ANDROID_SERIAL")
# the iOS device under test as Frida names it (its UDID); unset means an app of the iOS Simulator, which runs on the
# local device of this Mac
IOS_FRIDA_DEVICE = os.environ.get("IOS_FRIDA_DEVICE")
# DerivedData of a WebDriverAgent built before the tests, e.g. by .github/scripts/ios/build-webdriveragent.sh, which
# the iOS sessions start without building; unset means the first session builds it, which can take minutes
WDA_DERIVED_DATA_PATH = os.environ.get("WDA_DERIVED_DATA_PATH")

# Timeouts in seconds. Each step takes a few seconds on a CI emulator; the timeouts only decide how
# soon a hanging app or frooky fails the test.
APP_START_TIMEOUT = 30
UI_TIMEOUT = 20
NEW_COMMAND_TIMEOUT = 600

FROOKY_READY_TIMEOUT = 30
# for spawn, this includes the app's start-up
FROOKY_EVENT_TIMEOUT = 20
# the agent sends queued events every 100 ms (SEND_INTERVAL_MS), so 0.5 s covers the last batch
FROOKY_EVENT_SETTLE = 0.5
# how often the waits check their condition
POLL_INTERVAL = 0.1
# frooky detaches within a second or two; past this it is killed, e.g. when the app hangs
FROOKY_STOP_TIMEOUT = 10
# how long to let the app's test flow run on platforms without a result locator
MASTG_RESULT_FALLBACK_WAIT = 10

MAIN_ACTIVITY = "org.owasp.mastestapp.MainActivity"
# the result text view shows only this until mastgTest() has returned
MASTG_DEFAULT_MESSAGE = 'Click "Start" to run the test.'

FROOKY_OUTPUT_NAME = "output.json"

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


@pytest.hookimpl(wrapper=True)
def pytest_runtest_makereport(item, call):
    report = yield
    if report.failed and report.when in ("setup", "call") and item.funcargs.get("platform") == "android":
        _record_failure(item, report)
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


def _app_bundle_id(target_app):
    """e.g. `value-passing-java` -> `value_passing_java.frooky.target.app`"""
    return f"{target_app.replace('-', '_')}.frooky.target.app"


def _frooky_device_args(platform):
    if platform == "ios":
        return ["-D", IOS_FRIDA_DEVICE] if IOS_FRIDA_DEVICE else []
    return ["-D", ANDROID_SERIAL] if ANDROID_SERIAL else ["-U"]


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
        if not IOS_FRIDA_DEVICE and not _simulator_window_open():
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


def _result_view(app_bundle_id=None):
    if app_bundle_id:
        return (AppiumBy.XPATH, f'//*[@package="{app_bundle_id}" and starts-with(@text, "Click ")]')
    return (AppiumBy.XPATH, '//*[starts-with(@text, "Click ")]')


def _wait_for_pid(driver, platform, app_bundle_id):
    """Resolve the PID of the freshly launched app via Appium only."""
    deadline = time.monotonic() + APP_START_TIMEOUT
    while time.monotonic() < deadline:
        if platform == "android":
            try:
                output = driver.execute_script("mobile: shell", {"command": "pidof", "args": [app_bundle_id]})
            except WebDriverException:
                # pidof exits with 1 while the process doesn't exist yet
                output = ""
            pid = (output or "").strip().split(" ")[0]
        else:
            info = driver.execute_script("mobile: activeAppInfo") or {}
            pid = str(info["pid"]) if info.get("bundleId") == app_bundle_id else ""

        if pid.isdigit():
            return pid
        time.sleep(POLL_INTERVAL)

    pytest.fail(f"Timed out waiting for PID of {app_bundle_id}")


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


def _stop_apps(driver, previous_app, app_bundle_id):
    if previous_app and previous_app != app_bundle_id:
        driver.terminate_app(previous_app)
    driver.terminate_app(app_bundle_id)


def _driver_with_app_stopped(platform, appium_drivers, active_apps, app_bundle_id):
    """The shared Appium session, with app_bundle_id and the previous test's app stopped and nothing launched.

    A fresh process per test: an app left stuck by a failed run (e.g. frooky killed while detaching)
    otherwise times out every following attach."""
    previous_app = active_apps.get(platform)
    driver = appium_drivers.get(platform)
    if driver is not None:
        try:
            _stop_apps(driver, previous_app, app_bundle_id)
        except WebDriverException:
            # the session is gone, e.g. after a UiAutomator2 crash
            appium_drivers.pop(platform)
            driver = None
    if driver is None:
        driver = appium_drivers[platform] = _new_session(_build_options(platform, app_bundle_id))
        _stop_apps(driver, previous_app, app_bundle_id)
    active_apps[platform] = app_bundle_id
    return driver


@pytest.fixture
def app_session(platform, appium_drivers, active_apps):
    """Launch a fresh process of the target app and hand out a driver bound to it."""

    def _launch(app_bundle_id):
        driver = _driver_with_app_stopped(platform, appium_drivers, active_apps, app_bundle_id)
        driver.activate_app(app_bundle_id)
        pid = _wait_for_pid(driver, platform, app_bundle_id)
        # attaching while the app still starts up can time out syncing with the agent; require the
        # target package to be in the foreground so a previous target app with the same UI can't match
        start_locator = _start_button(platform, app_bundle_id)
        WebDriverWait(driver, APP_START_TIMEOUT).until(lambda d: (platform != "android" or d.current_package == app_bundle_id) and bool(d.find_elements(*start_locator)))
        return driver, pid

    return _launch


@pytest.fixture
def mastg_app_click_start(platform):
    """Replaces maestro/mastg_demo.yaml: press the start button."""

    def _flow(driver, app_bundle_id=None):
        WebDriverWait(driver, UI_TIMEOUT).until(EC.element_to_be_clickable(_start_button(platform, app_bundle_id))).click()

    return _flow


@pytest.fixture
def mastg_app_wait_for_result(platform):
    """Wait until the app shows the result of mastgTest(), i.e. every hooked call has happened."""

    def _wait(driver, app_bundle_id=None):
        if platform != "android":
            time.sleep(MASTG_RESULT_FALLBACK_WAIT)
            return
        locator = _result_view(app_bundle_id)
        WebDriverWait(driver, UI_TIMEOUT, ignored_exceptions=[StaleElementReferenceException]).until(lambda d: d.find_element(*locator).text.strip() != MASTG_DEFAULT_MESSAGE)

    return _wait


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
        for chunk in iter(lambda: process.stdout.read1(4096), b""):
            chunks.append(chunk.decode("utf8", errors="replace"))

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


def _fail(message, process, chunks):
    pytest.fail(f"{message}\n--- frooky output ---\n{''.join(chunks)}")


def _wait_for_frooky(process, chunks):
    deadline = time.monotonic() + FROOKY_READY_TIMEOUT
    while time.monotonic() < deadline:
        if _hooks_resolved(chunks):
            return
        if process.poll() is not None:
            _fail(f"frooky exited with {process.returncode} before resolving hooks", process, chunks)
        time.sleep(POLL_INTERVAL)
    _fail("frooky never reported 'Hooks ready: <n> hooked' with hooked or waiting hooks", process, chunks)


def _wait_for_app_ui(driver, platform, app_bundle_id, process, chunks):
    """Wait until the spawned app's start screen is visible, failing immediately if frooky exits."""
    locator = _start_button(platform, app_bundle_id)
    deadline = time.monotonic() + APP_START_TIMEOUT
    while time.monotonic() < deadline:
        if process.poll() is not None:
            _fail(f"frooky exited with {process.returncode} while the app was starting", process, chunks)
        if (platform != "android" or driver.current_package == app_bundle_id) and driver.find_elements(*locator):
            return
        time.sleep(POLL_INTERVAL)
    _fail(f"{app_bundle_id} never showed its start screen", process, chunks)


def _wait_for_events(process, chunks, output_file_path):
    """Wait for the first event, then until the count stops growing."""
    deadline = time.monotonic() + FROOKY_EVENT_TIMEOUT
    while _count_events(output_file_path) == 0:
        if process.poll() is not None:
            _fail(f"frooky exited with {process.returncode} before writing events", process, chunks)
        if time.monotonic() > deadline:
            _fail(f"no events written to {output_file_path} after pressing Start", process, chunks)
        time.sleep(POLL_INTERVAL)

    previous = -1
    while True:
        current = _count_events(output_file_path)
        if current == previous:
            return
        previous = current
        time.sleep(FROOKY_EVENT_SETTLE)


def _wait_after_click_with_no_events_expected(process, chunks):
    """For tests where the click should legitimately produce zero events (e.g. an event-level
    callerFilter that matches nothing): give the last batch time to arrive, without treating
    an empty output.json as a failure."""
    time.sleep(FROOKY_EVENT_SETTLE)
    if process.poll() is not None:
        _fail(f"frooky exited with {process.returncode} unexpectedly", process, chunks)


def _stop_frooky(process):
    """SIGINT first, so frooky can detach the agent and flush its NDJSON output."""
    if process.poll() is None:
        process.send_signal(signal.SIGINT)
        try:
            process.wait(timeout=FROOKY_STOP_TIMEOUT)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()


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
def run_frooky(platform, output_file_path, app_session, mastg_app_click_start, mastg_app_wait_for_result, tmp_path):
    def _run_frooky(hook_file_yaml, target_app, expect_events=True):
        """Launch target_app, attach frooky with hook_file_yaml, then click Start.

        Set expect_events=False for a hook file that's expected to legitimately produce zero
        events (e.g. an callerFilter matching nothing) - otherwise the normal
        "wait for the first event" step would time out waiting for something that never comes.
        """
        app_bundle_id = _app_bundle_id(target_app)

        # 1. Appium launches the app, resolve its PID
        driver, target_app_pid = app_session(app_bundle_id)

        # written as real YAML text (not json.dumps'd) so frooky's own yaml.safe_load path is
        # exercised end to end, not just its JSON-is-a-subset-of-YAML fallback.
        hook_path = tmp_path / "hooks.yaml"
        hook_path.write_text(hook_file_yaml, encoding="utf8")

        process, chunks, _ = _start_frooky([*_frooky_device_args(platform), "-p", str(target_app_pid), "-o", str(output_file_path), str(hook_path)], tmp_path)

        try:
            # 2. frooky is ready once it reports resolved hooks
            _wait_for_frooky(process, chunks)

            # 3. only now trigger the UI
            mastg_app_click_start(driver, app_bundle_id)
            mastg_app_wait_for_result(driver, app_bundle_id)

            # 4. the events are produced by the click, so wait for them here
            if expect_events:
                _wait_for_events(process, chunks, output_file_path)
            else:
                _wait_after_click_with_no_events_expected(process, chunks)
        finally:
            _stop_frooky(process)

        return output_file_path

    return _run_frooky


@pytest.fixture
def run_frooky_spawn(platform, output_file_path, appium_drivers, active_apps, tmp_path):
    def _run_frooky_spawn(hook_file_yaml, target_app, user_scripts=()):
        """Let frooky spawn target_app (-f) with hook_file_yaml, and collect the events of the app's startup.

        No UI is triggered: this is for hooks on code that runs while the app starts. `user_scripts` are
        paths of Frida scripts loaded with -l before the agent."""
        app_bundle_id = _app_bundle_id(target_app)
        # frooky starts the app, so it must not run yet
        driver = _driver_with_app_stopped(platform, appium_drivers, active_apps, app_bundle_id)

        hook_path = tmp_path / "hooks.yaml"
        hook_path.write_text(hook_file_yaml, encoding="utf8")

        user_script_args = [arg for script in user_scripts for arg in ("-l", str(script))]
        process, chunks, _ = _start_frooky([*_frooky_device_args(platform), "-f", app_bundle_id, *user_script_args, "-o", str(output_file_path), str(hook_path)], tmp_path)

        try:
            _wait_for_frooky(process, chunks)
            _wait_for_app_ui(driver, platform, app_bundle_id, process, chunks)
            _wait_for_events(process, chunks, output_file_path)
        finally:
            _stop_frooky(process)

        return output_file_path

    return _run_frooky_spawn


# frooky logs e.g. `Updated hooks.yaml: 1 removed, 2 unchanged` once a changed hook file is applied (-w)
FROOKY_UPDATED_PATTERN = re.compile(r"Updated hooks\.yaml:")


class WatchedFrooky:
    """A frooky process started with `-w`, whose hook file can be changed while it runs."""

    def __init__(self, process, chunks, driver, hook_path, output_file_path, click_start):
        self._process = process
        self._chunks = chunks
        self._driver = driver
        self._hook_path = hook_path
        self._output_file_path = output_file_path
        self._click_start = click_start

    def _events(self):
        return list(_iter_events(self._output_file_path)) if self._output_file_path.is_file() else []

    def click_start_and_collect(self, expected_event):
        """Press Start and return the events of this round only that match expected_event."""
        offset = len(self._events())
        self._click_start(self._driver)
        deadline = time.monotonic() + FROOKY_EVENT_TIMEOUT
        while len(self._events()) == offset:
            if self._process.poll() is not None:
                _fail(f"frooky exited with {self._process.returncode} before writing events", self._process, self._chunks)
            if time.monotonic() > deadline:
                _fail("no new events written after pressing Start", self._process, self._chunks)
            time.sleep(POLL_INTERVAL)
        previous = -1
        while (current := len(self._events())) != previous:
            previous = current
            time.sleep(FROOKY_EVENT_SETTLE)
        return [event for event in self._events()[offset:] if _matches_subset_pattern_recursive(event, expected_event)]

    def update_hook_file(self, hook_file_yaml):
        """Rewrite the hook file and wait until frooky applied it."""
        applied = len(FROOKY_UPDATED_PATTERN.findall("".join(self._chunks)))
        self._hook_path.write_text(hook_file_yaml, encoding="utf8")
        deadline = time.monotonic() + FROOKY_READY_TIMEOUT
        while len(FROOKY_UPDATED_PATTERN.findall("".join(self._chunks))) == applied:
            if self._process.poll() is not None:
                _fail(f"frooky exited with {self._process.returncode} while reloading", self._process, self._chunks)
            if time.monotonic() > deadline:
                _fail("frooky never applied the changed hook file", self._process, self._chunks)
            time.sleep(POLL_INTERVAL)


@pytest.fixture
def run_frooky_watch(platform, output_file_path, app_session, mastg_app_click_start, tmp_path):
    """Like run_frooky, but starts frooky with `-w` and hands out a WatchedFrooky for the test to drive.
    frooky is stopped after the test."""
    processes = []

    def _run_frooky_watch(hook_file_yaml, target_app):
        app_bundle_id = _app_bundle_id(target_app)
        driver, target_app_pid = app_session(app_bundle_id)
        hook_path = tmp_path / "hooks.yaml"
        hook_path.write_text(hook_file_yaml, encoding="utf8")

        # -v: the agent's `Updated hooks.yaml: ...` summary is an info log
        process, chunks, _ = _start_frooky([*_frooky_device_args(platform), "-w", "-v", "-p", str(target_app_pid), "-o", str(output_file_path), str(hook_path)], tmp_path)
        processes.append(process)
        _wait_for_frooky(process, chunks)
        return WatchedFrooky(process, chunks, driver, hook_path, output_file_path, lambda d: mastg_app_click_start(d, app_bundle_id))

    yield _run_frooky_watch

    for process in processes:
        _stop_frooky(process)
