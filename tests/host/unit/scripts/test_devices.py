from __future__ import annotations

import argparse
import importlib.util
import json
import socket
import subprocess
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest
import urllib3
from selenium.common.exceptions import WebDriverException
from urllib3.exceptions import HTTPError

SCRIPTS = Path(__file__).resolve().parents[4] / "scripts"
if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))

spec_ios_disc = importlib.util.spec_from_file_location("_ios_host_discovery", SCRIPTS / "_ios_host_discovery.py")
assert spec_ios_disc and spec_ios_disc.loader
_ios_host_discovery = importlib.util.module_from_spec(spec_ios_disc)
sys.modules["_ios_host_discovery"] = _ios_host_discovery
spec_ios_disc.loader.exec_module(_ios_host_discovery)

spec_common = importlib.util.spec_from_file_location("_devices", SCRIPTS / "_devices.py")
assert spec_common and spec_common.loader
_devices = importlib.util.module_from_spec(spec_common)
sys.modules["_devices"] = _devices
spec_common.loader.exec_module(_devices)

spec_bridge = importlib.util.spec_from_file_location("_wda_bridge", SCRIPTS / "_wda_bridge.py")
assert spec_bridge and spec_bridge.loader
_wda_bridge = importlib.util.module_from_spec(spec_bridge)
sys.modules["_wda_bridge"] = _wda_bridge
spec_bridge.loader.exec_module(_wda_bridge)

spec_cli = importlib.util.spec_from_file_location("devices_cli", SCRIPTS / "devices.py")
assert spec_cli and spec_cli.loader
devices_cli = importlib.util.module_from_spec(spec_cli)
sys.modules["devices_cli"] = devices_cli
spec_cli.loader.exec_module(devices_cli)


@pytest.fixture(autouse=True)
def device_config(tmp_path):
    path = tmp_path / "frooky-devices.yaml"
    with patch.object(_devices, "DEVICE_CONFIG_PATH", path):
        yield path


def parse_args(*argv: str) -> argparse.Namespace:
    return devices_cli.build_parser().parse_args(argv)


class TestSelectionAndShorthands:
    def test_selects_shorthand_targets_and_enriches_adhoc_wifi_frida_host(self):
        sim = _devices.Device(
            id="SIM-UDID-1",
            platform="ios",
            kind="simulator",
            frida_mode="gadget",
            frida_host="host.docker.internal:27042",
            appium_udid="SIM-UDID-1",
        )
        phone = _devices.Device(
            id="00008110-0011223344556677",
            platform="ios",
            kind="device",
            frida_mode="gadget",
            frida_host="host.docker.internal:27043",
            appium_udid="00008110-0011223344556677",
            team_id="AB12CD34EF",
        )

        with patch.object(devices_cli, "discover_devices", return_value=[sim, phone]):
            args_sim = argparse.Namespace(devices=["ios-simulator"], platform=None, appium=None, frida_host=None, all=False)
            assert devices_cli._select_devices(args_sim, default_all=False, probe_remote=False) == [sim]

            args_dev = argparse.Namespace(devices=["ios-device"], platform=None, appium=None, frida_host=None, all=False)
            assert devices_cli._select_devices(args_dev, default_all=False, probe_remote=False) == [phone]

            args_wifi = argparse.Namespace(
                devices=None,
                platform="ios",
                kind="device",
                frida_host="192.168.1.50",
                frida_target="Gadget",
                udid=None,
                team_id=None,
                bundle_id=None,
                appium=None,
                all=False,
            )
            [adhoc] = devices_cli._select_devices(args_wifi, default_all=False, probe_remote=False)

        assert adhoc.frida_host == "192.168.1.50:27042"
        assert adhoc.appium_udid == "00008110-0011223344556677"
        assert adhoc.team_id == "AB12CD34EF"
        env = devices_cli._integration_env(adhoc, "http://host.docker.internal:4723")
        assert env["DEVICE_UDID"] == "00008110-0011223344556677"
        assert env["IOS_TEAM_ID"] == "AB12CD34EF"
        assert env["IOS_FRIDA_HOST"] == "192.168.1.50:27042"
        assert env["IOS_FRIDA_TARGET"] == "Gadget"
        assert env["IOS_WDA_URL"] == "http://192.168.1.50:8100"

    def test_rejects_ambiguous_shorthand_and_removed_config_flag(self):
        emu1 = _devices.Device(id="emulator-5554", platform="android", kind="emulator", frida_mode="server")
        emu2 = _devices.Device(id="emulator-5556", platform="android", kind="emulator", frida_mode="server")
        with (
            patch.object(devices_cli, "discover_devices", return_value=[emu1, emu2]),
            pytest.raises(SystemExit, match="Ambiguous device shorthand 'emulator'"),
        ):
            args = argparse.Namespace(devices=["emulator"], platform=None, appium=None, frida_host=None, all=False)
            devices_cli._select_devices(args, default_all=False, probe_remote=False)

        parser = devices_cli.build_parser()
        with pytest.raises(SystemExit):
            parser.parse_args(["list", "--config", "foo.yaml"])


class FakeDriver:
    def __init__(self, active: str):
        self.active = active
        self.terminated: list[str] = []
        self.activated: list[str] = []
        self.closed = False

    def execute_script(self, script: str):
        assert script == "mobile: activeAppInfo"
        return {"bundleId": self.active}

    def terminate_app(self, app_id: str):
        self.terminated.append(app_id)
        if app_id != self.active:
            raise WebDriverException("not running")

    def activate_app(self, app_id: str):
        self.activated.append(app_id)
        self.active = app_id

    def quit(self):
        self.closed = True


class TestAppiumRestartGadget:
    def test_stops_all_ios_target_apps_passes_xcode_org_id_and_waits_for_gadget(self):
        device = _devices.Device(
            id="ios-phone",
            platform="ios",
            kind="device",
            frida_mode="gadget",
            frida_host="192.168.1.50:27042",
            appium_udid="00008110-0011223344556677",
            team_id="AB12CD34EF",
        )
        driver = FakeDriver("value_passing.frooky.target.app")

        with (
            patch("appium.webdriver.Remote", return_value=driver) as remote,
            patch.object(_devices, "wait_for_tcp_closed", return_value=True) as wait_closed,
            patch.object(_devices, "wait_for_frida_gadget", return_value=True) as wait_gadget,
            patch.object(_devices, "frida_gadget_bundle_id", return_value="value_passing_release.frooky.target.app") as gadget_id,
        ):
            _devices.appium_restart_app(
                "http://host.docker.internal:4723",
                device,
                "value_passing_release.frooky.target.app",
            )

        session_caps = remote.call_args.kwargs["options"].to_capabilities()
        assert session_caps["appium:xcodeOrgId"] == "AB12CD34EF"
        assert session_caps["appium:xcodeSigningId"] == "Apple Development"
        assert session_caps["appium:updatedWDABundleId"] == "frooky.ab12cd34ef.WebDriverAgentRunner"
        assert session_caps["appium:allowProvisioningDeviceRegistration"] is True
        assert {"value_passing.frooky.target.app", "value_passing_release.frooky.target.app"} <= set(driver.terminated)
        assert driver.activated == ["value_passing_release.frooky.target.app"]
        assert driver.closed
        wait_closed.assert_called_once_with("192.168.1.50:27042")
        wait_gadget.assert_called_once_with("192.168.1.50:27042", target="Gadget", timeout=_devices.GADGET_PORT_TIMEOUT)
        gadget_id.assert_called_once_with("192.168.1.50:27042", target="Gadget")

    def test_retries_when_first_launch_leaves_gadget_unresponsive_or_wrong_bundle(self):
        device = _devices.Device(
            id="ios-sim",
            platform="ios",
            kind="simulator",
            frida_mode="gadget",
            frida_host="host.docker.internal:27042",
        )
        driver = FakeDriver("value_passing.frooky.target.app")

        with (
            patch("appium.webdriver.Remote", return_value=driver),
            patch.object(_devices, "wait_for_tcp_closed", return_value=True),
            patch.object(_devices, "wait_for_frida_gadget", return_value=True),
            patch.object(
                _devices,
                "frida_gadget_bundle_id",
                side_effect=["value_passing_release.frooky.target.app", "value_passing.frooky.target.app"],
            ) as gadget_id,
        ):
            _devices.appium_restart_app("http://host.docker.internal:4723", device, "value_passing.frooky.target.app")

        assert len(driver.activated) == 2
        assert gadget_id.call_count == 2

    def test_reports_errors_of_the_appium_client_as_runtime_errors(self):
        device = _devices.Device(id="emulator-5554", platform="android", kind="emulator", frida_mode="server")

        with patch("appium.webdriver.Remote", side_effect=WebDriverException("no space left")), pytest.raises(RuntimeError, match="session for emulator-5554: no space left"):
            _devices.appium_restart_app("http://127.0.0.1:4723", device, "a.b")

        driver = MagicMock()
        driver.activate_app.side_effect = WebDriverException("not installed")
        with patch("appium.webdriver.Remote", return_value=driver), pytest.raises(RuntimeError, match="could not activate a.b on emulator-5554: not installed"):
            _devices.appium_restart_app("http://127.0.0.1:4723", device, "a.b")
        assert driver.activate_app.call_count == 2

        driver.activate_app.side_effect = HTTPError("timed out")
        with patch("appium.webdriver.Remote", return_value=driver), pytest.raises(RuntimeError, match="stopped answering .* timed out"):
            _devices.appium_restart_app("http://127.0.0.1:4723", device, "a.b")
        assert driver.quit.call_count == 2

    def test_clamps_wda_platform_version_to_host_sdk_and_diagnoses_missing_driver_or_team_id(self):
        newer_phone = _devices.Device(
            id="ios-phone",
            platform="ios",
            kind="device",
            frida_mode="gadget",
            frida_host="127.0.0.1:27043",
            os_version="27.3",
            sdk_version="27.2",
            appium_udid="00008140-00045506363A801C",
            team_id="D63BQ5LV59",
        )
        assert _devices.ios_wda_platform_version(newer_phone) == "27.2"
        env = devices_cli._integration_env(newer_phone, "http://host.docker.internal:4723")
        assert env["IOS_WDA_PLATFORM_VERSION"] == "27.2"

        older_phone = _devices.Device(
            id="ios-phone-old",
            platform="ios",
            kind="device",
            frida_mode="gadget",
            os_version="27.1",
            sdk_version="27.2",
        )
        assert _devices.ios_wda_platform_version(older_phone) is None

        with (
            patch.object(_devices, "appium_reachable", return_value=True),
            patch.object(_devices, "installed_appium_drivers", return_value=["uiautomator2"]),
            pytest.raises(RuntimeError, match='appium driver install "xcuitest@\\^13"'),
        ):
            _devices.verify_appium_ready("http://127.0.0.1:4723", ["ios"])

        err_driver = _devices._format_appium_session_error(
            newer_phone,
            "Could not find a driver for automationName 'XCUITest' and platformName 'iOS'",
        )
        assert 'appium driver install "xcuitest@^13"' in err_driver

        no_team_phone = _devices.Device(id="ios-phone", platform="ios", kind="device", frida_mode="gadget")
        assert "Xcode -> Settings -> Accounts" in _devices._format_appium_session_error(no_team_phone, "xcodebuild failed")

    def test_prepare_provisions_ios_gadget_targets_via_appium(self):
        phone = _devices.Device(
            id="00008140-00045506363A801C",
            platform="ios",
            kind="device",
            frida_mode="gadget",
            frida_host="127.0.0.1:27043",
            appium_udid="00008140-00045506363A801C",
            team_id="D63BQ5LV59",
        )
        args = devices_cli.build_parser().parse_args(["prepare", "-d", "ios-device"])
        with (
            patch.object(devices_cli, "_select_devices", return_value=[phone]),
            patch.object(devices_cli, "verify_appium_ready") as verify_mock,
            patch.object(devices_cli, "appium_restart_app") as restart_mock,
        ):
            assert devices_cli.cmd_prepare(args) == 0

        verify_mock.assert_called_once()
        restart_mock.assert_called_once_with("http://host.docker.internal:4723" if "APPIUM_URL" in devices_cli.os.environ else _devices.APPIUM_DEFAULT_URL, phone, "value_passing.frooky.target.app")


class TestInstallAndDeleteDevices:
    def test_parser_exposes_expected_commands_without_sync_or_check(self):
        parser = devices_cli.build_parser()
        assert parser.parse_args(["delete", "value-passing-java"]).command == "delete"
        assert parser.parse_args(["uninstall", "value-passing-java"]).command == "uninstall"
        assert parser.parse_args(["test-unit"]).command == "test-unit"
        for removed in ("sync", "check"):
            with pytest.raises(SystemExit):
                parser.parse_args([removed])

    def test_installs_built_ios_simulator_bundle_and_errors_when_missing(self, tmp_path):
        sim = _devices.Device(
            id="ios-simulator",
            platform="ios",
            kind="simulator",
            frida_mode="gadget",
            appium_udid="SIM-UDID-1234",
        )
        with patch.object(devices_cli, "IOS_TARGET_APPS_DIR", tmp_path):
            with pytest.raises(SystemExit, match="target_apps.py build -p ios --gadget"):
                devices_cli._install_ios_devices([sim], ["value-passing"])

            (tmp_path / "dist" / "value-passing.app").mkdir(parents=True)
            make_calls: list[tuple[str, str, list[str]]] = []

            def fake_make_ios(target, app, make_vars, capture=False):
                make_calls.append((target, app, list(make_vars)))
                return MagicMock(returncode=0, stdout="", stderr="")

            with patch.object(devices_cli, "_make_ios", side_effect=fake_make_ios):
                results = devices_cli._install_ios_devices([sim], ["value-passing"])

        assert results == {"ios-simulator": True}
        assert make_calls == [("install", "value-passing", ["PLATFORM=simulator", "SIM_UDID=SIM-UDID-1234"])]

    def test_android_install_skips_matching_hash_and_delete_is_idempotent(self, tmp_path):
        device = _devices._android_device("emulator-5554", "emulator-5554")
        apk = tmp_path / "value-passing-java.apk"
        apk.write_bytes(b"apk-bytes")

        with (
            patch.object(devices_cli, "_android_installed_hash", return_value="matching-hash"),
            patch("subprocess.run") as run_mock,
        ):
            assert devices_cli._install_android_app(device, "value-passing-java", apk, "matching-hash") is True
            run_mock.assert_not_called()

        with (
            patch.object(devices_cli, "_android_installed_apk_path", side_effect=[None, "/data/app/base.apk"]),
            patch("subprocess.run", return_value=MagicMock(returncode=0, stdout="Success", stderr="")) as run_mock,
        ):
            assert devices_cli._delete_android_app(device, "value-passing-java") is True
            run_mock.assert_not_called()
            assert devices_cli._delete_android_app(device, "value-passing-java") is True
            run_mock.assert_called_once()


class TestAgentTestCommand:
    def test_keeps_default_suite_paths_when_only_option_flags_are_passed(self):
        android = _devices.Device(id="emulator-5554", platform="android", kind="emulator", frida_mode="server")
        ios_local = _devices.Device(id="SIM-UDID", platform="ios", kind="simulator", frida_mode="local", bundle_id="value_passing.frooky.target.app")
        ios_gadget = _devices.Device(id="ios-sim", platform="ios", kind="simulator", frida_mode="gadget", frida_host="127.0.0.1:27042")

        with patch.object(devices_cli, "_android_installed_apps", return_value={_devices.DEFAULT_ANDROID_PACKAGE_ID}):
            cmd_a, env_a, _ = devices_cli._agent_test_command(android, "http://127.0.0.1:4723", extra_args=["-o", "test-results-agent-android.json"])
        cmd_l, _, _ = devices_cli._agent_test_command(ios_local, "http://127.0.0.1:4723", extra_args=["-o", "test-results-agent-ios.json"])
        with patch.object(devices_cli, "frida_gadget_bundle_id", return_value="value_passing.frooky.target.app"):
            cmd_g, _, _ = devices_cli._agent_test_command(ios_gadget, "http://127.0.0.1:4723", extra_args=["-o", "report.json"], restart_gadget=False)

        assert cmd_a == ["npm", "run", "test:android", "--", "-D", "emulator-5554", "-o", "test-results-agent-android.json"]
        assert "FRIDA_TEST_APP" not in env_a
        assert cmd_l == ["npm", "run", "test:ios:simulator", "--", "-o", "test-results-agent-ios.json"]
        assert cmd_g == ["npx", "frida-test", "-H", "127.0.0.1:27042", "-n", "Gadget", "-o", "report.json", *devices_cli.IOS_AGENT_TEST_PATHS]

    def test_android_errors_with_install_hint_when_target_app_is_missing(self):
        android = _devices.Device(id="emulator-5554", platform="android", kind="emulator", frida_mode="server")

        with (
            patch.object(devices_cli, "_android_installed_apps", return_value={"com.android.settings"}),
            pytest.raises(RuntimeError, match="value_passing_java.frooky.target.app is not installed on emulator-5554"),
        ):
            devices_cli._agent_test_command(android, "http://127.0.0.1:4723")

    def test_switches_to_explicit_paths_when_positional_test_paths_are_passed(self):
        android = _devices.Device(id="emulator-5554", platform="android", kind="emulator", frida_mode="server")

        with patch.object(devices_cli, "_android_installed_apps", return_value={_devices.DEFAULT_ANDROID_PACKAGE_ID}):
            cmd, _, _ = devices_cli._agent_test_command(android, "http://127.0.0.1:4723", extra_args=["-o", "report.json", "./src/shared"])

        assert cmd == ["npm", "run", "frida-test:android", "--", "-D", "emulator-5554", "-o", "report.json", "./src/shared"]

    def test_android_gadget_target_uses_remote_frida_host_and_android_test_paths(self):
        android_gadget = _devices.Device(
            id="android-gadget",
            platform="android",
            kind="device",
            frida_mode="gadget",
            frida_host="127.0.0.1:27042",
        )
        cmd, _, _ = devices_cli._agent_test_command(android_gadget, "http://127.0.0.1:4723", restart_gadget=False)
        assert cmd == [
            "npx",
            "frida-test",
            "-H",
            "127.0.0.1:27042",
            "-n",
            "Gadget",
            "./src/android",
            "./src/shared",
            "./src/gum",
            "./src/native",
            "./src/FrookyAgent.test.ts",
        ]

    def test_deduplicates_shared_suites_across_multiple_devices_and_runs_in_parallel(self):
        emu1 = _devices.Device(id="emulator-5554", platform="android", kind="emulator", frida_mode="server")
        emu2 = _devices.Device(id="emulator-5556", platform="android", kind="emulator", frida_mode="server")
        ios_gadget = _devices.Device(id="ios-sim", platform="ios", kind="simulator", frida_mode="gadget", frida_host="127.0.0.1:27042")

        cmds: list[list[str]] = []
        lock = threading.Lock()

        def fake_run(cmd, **_kwargs):
            with lock:
                cmds.append(list(cmd))
            return MagicMock(returncode=0, stdout="ok\n")

        args = argparse.Namespace(
            adb_host=None,
            appium=None,
            devices=None,
            platform=None,
            all=True,
            frida_host=None,
            pattern=None,
            no_restart=True,
            full=False,
            jobs=0,
        )
        with (
            patch.object(devices_cli, "_select_devices", return_value=[emu1, emu2, ios_gadget]),
            patch.object(devices_cli, "_android_installed_apps", return_value={_devices.DEFAULT_ANDROID_PACKAGE_ID}),
            patch.object(devices_cli, "frida_gadget_bundle_id", return_value="value_passing.frooky.target.app"),
            patch("subprocess.run", side_effect=fake_run),
        ):
            assert devices_cli.cmd_test_agent(args, []) == 0

        by_first_flag = {" ".join(cmd[:5]): cmd for cmd in cmds}
        assert ["npm", "run", "test:android", "--", "-D", "emulator-5554"] in cmds
        assert ["npm", "run", "frida-test:android", "--", "-D", "emulator-5556", "./src/android", "./src/gum", "./src/native"] in cmds
        assert by_first_flag["npx frida-test -H 127.0.0.1:27042 -n"] == [
            "npx",
            "frida-test",
            "-H",
            "127.0.0.1:27042",
            "-n",
            "Gadget",
            "./src/ios",
            "./src/gum",
            "./src/native",
        ]

    def test_parallel_integration_assigns_distinct_appium_system_ports_and_serializes_adb_by_default(self):
        emu1 = _devices.Device(id="emulator-5554", platform="android", kind="emulator", frida_mode="server")
        emu2 = _devices.Device(id="emulator-5556", platform="android", kind="emulator", frida_mode="server")
        ios_sim = _devices.Device(id="ios-sim", platform="ios", kind="simulator", frida_mode="gadget", frida_host="127.0.0.1:27042")
        seen_envs: dict[str, str | None] = {}
        active_android = 0
        max_active_android = 0
        lock = threading.Lock()

        def fake_run(_cmd, *, env=None, **_kwargs):
            nonlocal active_android, max_active_android
            serial = env.get("ANDROID_SERIAL")
            if serial:
                with lock:
                    seen_envs[serial] = env.get("APPIUM_SYSTEM_PORT")
                    active_android += 1
                    max_active_android = max(max_active_android, active_android)
                try:
                    threading.Event().wait(0.02)
                finally:
                    with lock:
                        active_android -= 1
            return MagicMock(returncode=0, stdout="passed\n")

        args = argparse.Namespace(adb_host=None, appium=None, devices=None, platform=None, all=True, frida_host=None, jobs=0)
        with (
            patch.object(devices_cli, "verify_appium_ready"),
            patch.object(devices_cli, "_select_devices", return_value=[emu1, emu2, ios_sim]),
            patch("subprocess.run", side_effect=fake_run),
        ):
            assert devices_cli.cmd_test_integration(args, []) == 0

        assert seen_envs == {"emulator-5554": "8210", "emulator-5556": "8211"}
        assert max_active_android == 1
        assert devices_cli._effective_jobs(0, 2, ["--report-log=results.json"]) == 1


class TestSocketAndFridaProbes:
    def test_proxy_immediate_eof_is_treated_as_closed_port(self):
        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.bind(("127.0.0.1", 0))
        srv.listen(5)
        addr = f"127.0.0.1:{srv.getsockname()[1]}"

        def close_immediately():
            while True:
                try:
                    conn, _ = srv.accept()
                except OSError:
                    break
                conn.close()

        threading.Thread(target=close_immediately, daemon=True).start()
        try:
            assert _devices.tcp_reachable(addr, timeout=0.5) is False
            assert _devices._probe_frida_websocket(addr, timeout=0.5) == "closed"
            dev = _devices.Device(id="ios-sim", platform="ios", kind="simulator", frida_mode="gadget", frida_host=addr)
            assert _devices.probe_remote_frida(dev).state == "offline (port closed)"
        finally:
            srv.close()

    def test_silent_open_socket_reports_unresponsive_without_stalling(self):
        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.bind(("127.0.0.1", 0))
        srv.listen(5)
        addr = f"127.0.0.1:{srv.getsockname()[1]}"
        held: list[socket.socket] = []

        def accept_and_hold():
            while True:
                try:
                    conn, _ = srv.accept()
                except OSError:
                    break
                held.append(conn)

        threading.Thread(target=accept_and_hold, daemon=True).start()
        try:
            assert _devices.tcp_reachable(addr, timeout=0.3) is True
            assert _devices._probe_frida_websocket(addr, timeout=0.2) == "unresponsive"
            dev = _devices.Device(id="ios-sim", platform="ios", kind="simulator", frida_mode="gadget", frida_host=addr)
            with patch.object(_devices, "_probe_frida_websocket", return_value="unresponsive"):
                assert _devices.probe_remote_frida(dev).state == "unresponsive (timeout)"
        finally:
            for conn in held:
                conn.close()
            srv.close()


class TestIosHostDiscovery:
    def test_parses_simctl_and_devicectl_skipping_disconnected_pairings(self):
        simctl = {
            "devices": {
                "com.apple.CoreSimulator.SimRuntime.iOS-18-3-1": [
                    {"udid": "SIM-1", "name": "iPhone 16", "state": "Booted"},
                    {"udid": "SIM-2", "name": "iPhone 15", "state": "Shutdown"},
                ],
                "com.apple.CoreSimulator.SimRuntime.watchOS-11-0": [
                    {"udid": "WATCH-1", "name": "Apple Watch", "state": "Booted"},
                ],
            }
        }
        devicectl = {
            "result": {
                "devices": [
                    {
                        "hardwareProperties": {
                            "platform": "iOS",
                            "udid": "DEV-CONNECTED",
                            "marketingName": "iPhone 15 Pro",
                            "cpuType": {"name": "arm64e"},
                        },
                        "deviceProperties": {"name": "Test Phone", "osVersionNumber": "18.2"},
                        "connectionProperties": {"pairingState": "paired", "transportType": "wired", "tunnelState": "available"},
                    },
                    {
                        "hardwareProperties": {"platform": "iOS", "udid": "DEV-REMEMBERED", "marketingName": "Old iPhone"},
                        "deviceProperties": {"osVersionNumber": "17.5"},
                        "connectionProperties": {"pairingState": "paired", "tunnelState": "unavailable"},
                    },
                ]
            }
        }

        sims = _ios_host_discovery.parse_simctl_devices(simctl, host_arch="aarch64")
        devs = _ios_host_discovery.parse_devicectl_devices(devicectl)

        assert sims == [
            {
                "id": "SIM-1",
                "kind": "simulator",
                "name": "iPhone 16",
                "os_version": "18.3.1",
                "arch": "arm64",
                "state": "booted",
                "udid": "SIM-1",
            }
        ]
        assert devs == [
            {
                "id": "DEV-CONNECTED",
                "kind": "device",
                "name": "iPhone 15 Pro",
                "os_version": "18.2",
                "arch": "arm64e",
                "state": "connected",
                "udid": "DEV-CONNECTED",
            }
        ]

    def test_http_discovery_server_exposes_usb_gadget_relay_and_team_id(self):
        fake_items = [
            {
                "id": "SIM-UDID-1",
                "kind": "simulator",
                "name": "iPhone 16 Pro",
                "os_version": "18.4",
                "arch": "arm64",
                "state": "booted",
                "udid": "SIM-UDID-1",
            },
            {
                "id": "USB-PHONE-UDID",
                "kind": "device",
                "name": "iPhone 16",
                "os_version": "18.4",
                "arch": "arm64e",
                "state": "connected",
                "udid": "USB-PHONE-UDID",
                "usb": True,
                "gadget_relay_port": 27043,
                "team_id": "AB12CD34EF",
            },
            {
                "id": "WIFI-PHONE-UDID",
                "kind": "device",
                "name": "iPhone 15",
                "os_version": "18.2",
                "arch": "arm64e",
                "state": "connected",
                "udid": "WIFI-PHONE-UDID",
                "team_id": "AB12CD34EF",
            },
        ]

        with (
            patch.object(_ios_host_discovery, "collect_local_ios_devices", return_value=fake_items),
            _ios_host_discovery._DiscoveryServer(("127.0.0.1", 0), _ios_host_discovery._DiscoveryHandler) as server,
        ):
            port = server.server_address[1]
            threading.Thread(target=server.serve_forever, daemon=True).start()
            try:
                url = f"http://127.0.0.1:{port}"
                with (
                    patch.dict("os.environ", {"IOS_DISCOVERY_URL": url}, clear=False),
                    patch.object(_devices.shutil, "which", return_value=None),
                    patch.object(_devices, "_probe_frida_websocket", return_value="closed"),
                ):
                    discovered = _devices.discover_devices(platform="ios")
            finally:
                server.shutdown()

        assert [(d.id, d.kind, d.frida_mode, d.frida_host, d.team_id, d.state) for d in discovered] == [
            ("SIM-UDID-1", "simulator", "gadget", "127.0.0.1:27042", None, "booted (gadget offline)"),
            ("USB-PHONE-UDID", "device", "gadget", "127.0.0.1:27043", "AB12CD34EF", "connected (gadget offline)"),
            ("WIFI-PHONE-UDID", "device", "gadget", None, "AB12CD34EF", "connected (plug in via USB or pass --frida-host)"),
        ]
        usb_env = devices_cli._integration_env(discovered[1], "http://host.docker.internal:4723")
        assert usb_env["DEVICE_UDID"] == "USB-PHONE-UDID"
        assert usb_env["IOS_TEAM_ID"] == "AB12CD34EF"
        assert usb_env["IOS_FRIDA_HOST"] == "127.0.0.1:27043"
        assert usb_env["IOS_FRIDA_TARGET"] == "Gadget"
        assert "IOS_WDA_URL" not in usb_env

    @pytest.mark.skipif(not hasattr(socket, "AF_UNIX"), reason="AF_UNIX not supported")
    def test_usbmux_relay_forwards_websocket_and_closes_when_gadget_offline(self):
        # Keep AF_UNIX path short (<104 chars on macOS, where $TMPDIR can be long).
        with tempfile.TemporaryDirectory(prefix="ux-", dir="/tmp") as sock_dir:
            sock_path = f"{sock_dir}/usbmuxd"
            state = {"gadget_online": True, "seen_connect_ports": []}
            mux_srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            mux_srv.bind(sock_path)
            mux_srv.listen(8)

            def handle_mux_conn(conn: socket.socket) -> None:
                with conn:
                    req = _ios_host_discovery._usbmux_recv_plist(conn)
                    msg_type = req.get("MessageType")
                    if msg_type == "ListDevices":
                        _ios_host_discovery._usbmux_send_plist(
                            conn,
                            {
                                "DeviceList": [
                                    {
                                        "DeviceID": 7,
                                        "Properties": {
                                            "ConnectionType": "USB",
                                            "SerialNumber": "000081100011223344556677",
                                        },
                                    },
                                    {
                                        "DeviceID": 8,
                                        "Properties": {
                                            "ConnectionType": "Network",
                                            "SerialNumber": "WIFI-ONLY-SERIAL",
                                        },
                                    },
                                ]
                            },
                        )
                    elif msg_type == "Connect":
                        state["seen_connect_ports"].append(req.get("PortNumber"))
                        if not state["gadget_online"]:
                            _ios_host_discovery._usbmux_send_plist(conn, {"MessageType": "Result", "Number": 3})
                            return
                        _ios_host_discovery._usbmux_send_plist(conn, {"MessageType": "Result", "Number": 0})
                        http_req = conn.recv(1024)
                        if b"Upgrade: websocket" in http_req:
                            conn.sendall(b"HTTP/1.1 101 Switching Protocols\r\n\r\n")

            def accept_mux() -> None:
                while True:
                    try:
                        conn, _ = mux_srv.accept()
                    except OSError:
                        break
                    threading.Thread(target=handle_mux_conn, args=(conn,), daemon=True).start()

            threading.Thread(target=accept_mux, daemon=True).start()
            manager = _ios_host_discovery.UsbmuxRelayManager(bind_host="127.0.0.1", base_port=0, socket_path=sock_path)
            try:
                usb_map = _ios_host_discovery.list_usbmux_usb_devices(socket_path=sock_path)
                assert usb_map == {"000081100011223344556677": 7}

                # Hyphenated devicectl ECID UDID matches unhyphenated usbmuxd SerialNumber.
                udid = "00008110-0011223344556677"
                ports = manager.sync_devices([udid])
                addr = f"127.0.0.1:{ports[udid]}"

                assert _devices._probe_frida_websocket(addr, timeout=2.0) == "open"
                assert state["seen_connect_ports"] == [socket.htons(27042)]

                state["gadget_online"] = False
                assert _devices._probe_frida_websocket(addr, timeout=2.0) == "closed"
                assert _devices.wait_for_tcp_closed(addr, timeout=2.0) is True

                assert manager.sync_devices([]) == {}
            finally:
                manager.close()
                mux_srv.close()


CONFIG = """
iphone: { gadget: 192.0.2.10 }
ios-simulator: { gadget: "192.0.2.20:27050", simulator: true }
a16-arm64: { adb: 192.0.2.20, serial: emulator-5554 }
a15-arm64: { adb: "192.0.2.20:5038", serial: R5CT10 }
"""


class TestDeviceConfig:
    def test_loads_entries_with_default_and_given_ports(self, device_config):
        device_config.write_text(CONFIG)
        iphone, simulator, a16, a15 = _devices.load_device_config()

        assert (iphone.id, iphone.platform, iphone.kind, iphone.frida_mode, iphone.frida_host) == ("iphone", "ios", "device", "gadget", "192.0.2.10:27042")
        assert (simulator.kind, simulator.frida_host) == ("simulator", "192.0.2.20:27050")
        assert (a16.id, a16.platform, a16.kind, a16.frida_mode, a16.serial, a16.adb_server) == ("a16-arm64", "android", "emulator", "server", "emulator-5554", "192.0.2.20:5037")
        assert (a15.kind, a15.serial, a15.adb_server) == ("device", "R5CT10", "192.0.2.20:5038")

    def test_example_file_is_valid(self):
        assert [d.id for d in _devices.load_device_config(SCRIPTS.parent / "frooky-devices.yaml.example")] == ["iphone", "ios-simulator", "a16-arm64", "a15-arm64"]

    @pytest.mark.parametrize("content", [None, "", "# only a comment"])
    def test_missing_or_empty_file_has_no_entries(self, device_config, content):
        if content is not None:
            device_config.write_text(content)
        assert _devices.load_device_config() == []

    @pytest.mark.parametrize(
        ("content", "message"),
        [
            ("phone: { gadgt: 192.0.2.10 }", "entry 'phone': unknown key 'gadgt' .allowed: gadget, simulator, adb, serial"),
            ("phone: { gadget: 27042 }", "entry 'phone': 'gadget' must be text"),
            ("phone: { gadget: 192.0.2.10, simulator: 1 }", "entry 'phone': 'simulator' must be true or false"),
            ("phone: { adb: 192.0.2.10, serial: 123456 }", "entry 'phone': 'serial' must be text, put it in quotes"),
            ("phone: { adb: 192.0.2.10 }", "entry 'phone': 'adb' needs the 'serial'"),
            ("phone: { gadget: 192.0.2.10, serial: X }", "entry 'phone': 'serial' only applies to 'adb'"),
            ("phone: { adb: 192.0.2.10, serial: X, simulator: true }", "entry 'phone': 'simulator' only applies to 'gadget'"),
            ("phone: { gadget: 192.0.2.10, adb: 192.0.2.10 }", "entry 'phone': needs either 'gadget' or 'adb'"),
            ("phone: {}", "entry 'phone': needs either 'gadget' or 'adb'"),
            ("phone: { gadget: 'http://192.0.2.10' }", "entry 'phone': 'gadget' must be <host> or <host>:<port>"),
            ("phone: { gadget: '192.0.2.10:99999' }", "entry 'phone': 'gadget' must be <host> or <host>:<port>"),
            ("phone: 192.0.2.10", "entry 'phone': expected"),
            ("15: { gadget: 192.0.2.10 }", "entry '15': the name must be text"),
            ("- phone", "expected entries such as"),
            ("phone: { gadget: ", "not valid YAML"),
        ],
    )
    def test_errors_name_the_entry(self, device_config, content, message):
        device_config.write_text(content)
        with pytest.raises(_devices.DeviceConfigError, match=f"^frooky-devices.yaml: {message}"):
            _devices.load_device_config()

    def test_cli_reports_a_broken_file_without_a_traceback(self, device_config):
        device_config.write_text("phone: { gadgt: 192.0.2.10 }")
        with patch.object(sys, "argv", ["devices.py", "list"]), pytest.raises(SystemExit, match="entry 'phone'"):
            devices_cli.main()


class TestConfiguredDeviceSelection:
    LOCAL = _devices._android_device("emulator-5554", "emulator-5554")

    @pytest.fixture(autouse=True)
    def config(self, device_config):
        device_config.write_text(CONFIG)
        with (
            patch.object(devices_cli, "probe_configured_devices", side_effect=lambda devices, *_: devices),
            patch.object(devices_cli, "discover_devices", return_value=[self.LOCAL]) as self.discover,
            patch.dict("os.environ", {"ADB_SERVER_SOCKET": "tcp:local:5037"}),
        ):
            yield

    def select(self, *argv: str):
        return devices_cli._select_devices(parse_args("test-agent", *argv), default_all=False)

    def test_name_selects_the_entry_before_shorthands_and_without_discovery(self):
        [simulator] = self.select("-d", "ios-simulator")
        assert simulator.frida_host == "192.0.2.20:27050"
        self.discover.assert_not_called()

    def test_serial_selects_the_local_device(self):
        assert self.select("-d", "emulator-5554") == [self.LOCAL]
        assert [d.id for d in self.select("-d", "a16-arm64", "-d", "emulator-5554")] == ["a16-arm64", "emulator-5554"]

    def test_serial_of_an_entry_does_not_stand_in_for_a_missing_local_device(self):
        self.discover.return_value = []
        with pytest.raises(SystemExit, match=r"Unknown device.*emulator-5554 .available: iphone, ios-simulator, a16-arm64, a15-arm64"):
            self.select("-d", "a16-arm64", "-d", "emulator-5554")

    def test_all_covers_local_devices_and_entries_once(self):
        assert [d.id for d in self.select("-a")] == ["emulator-5554", "iphone", "ios-simulator", "a16-arm64", "a15-arm64"]
        self.discover.return_value = []
        assert [d.id for d in self.select("-a", "--platform", "ios")] == ["iphone", "ios-simulator"]
        self.discover.return_value = [self.LOCAL]
        with patch.dict("os.environ", {"ADB_SERVER_SOCKET": "tcp:192.0.2.20:5037"}):
            assert [d.id for d in self.select("-a")] == ["iphone", "ios-simulator", "a16-arm64", "a15-arm64"]

    def test_options_win_over_the_entry(self):
        [phone] = self.select("-d", "iphone", "--frida-host", "192.0.2.99", "--kind", "simulator", "--udid", "UDID", "--frida-target", "App", "--bundle-id", "a.b")
        assert (phone.id, phone.frida_host, phone.kind, phone.appium_udid, phone.frida_target, phone.bundle_id) == ("iphone", "192.0.2.99:27042", "simulator", "UDID", "App", "a.b")
        [a16] = self.select("-d", "a16-arm64", "--adb-host", "192.0.2.99")
        assert (a16.adb_server, a16.serial) == ("192.0.2.99:5037", "emulator-5554")

    def test_omitted_options_keep_the_values_of_the_entry(self):
        [simulator] = self.select("-d", "ios-simulator")
        assert (simulator.kind, simulator.frida_target, simulator.bundle_id) == ("simulator", "Gadget", _devices.DEFAULT_IOS_BUNDLE_ID)

    @pytest.mark.parametrize(
        ("argv", "message"),
        [
            (["-d", "iphone", "--platform", "android"], "--platform android excludes .* iphone is ios"),
            (["-d", "a16-arm64", "--frida-host", "192.0.2.99"], "a16-arm64 is an adb entry"),
            (["-d", "iphone", "-d", "ios-simulator", "--frida-host", "192.0.2.99"], "needs a single -d"),
            ([], "Several devices available"),
        ],
    )
    def test_rejects_conflicting_options(self, argv, message):
        with pytest.raises(SystemExit, match=message):
            self.select(*argv)


class TestConfiguredDeviceRuns:
    @pytest.fixture(autouse=True)
    def entries(self, device_config):
        device_config.write_text(CONFIG)
        self.iphone, self.simulator, self.a16, self.a15 = _devices.load_device_config()
        self.a16.state = self.a15.state = "ready"

    def test_environment_carries_the_adb_server_of_each_device(self):
        local = _devices._android_device("emulator-5554", "emulator-5554")
        with patch.dict("os.environ", {"ADB_SERVER_SOCKET": "tcp:local:5037"}):
            envs = [devices_cli._integration_env(d, "http://192.0.2.20:4723") for d in (local, self.a16)]
            with patch.object(devices_cli, "_android_installed_apps", return_value=set()):
                command, agent_env, _ = devices_cli._agent_test_command(self.a16, "")
        assert [(env["ADB_SERVER_SOCKET"], env["ANDROID_SERIAL"]) for env in envs] == [("tcp:local:5037", "emulator-5554"), ("tcp:192.0.2.20:5037", "emulator-5554")]
        assert agent_env["ADB_SERVER_SOCKET"] == "tcp:192.0.2.20:5037"
        assert command == ["npm", "run", "test:android", "--", "-D", "emulator-5554"]

    def test_appium_of_an_adb_entry_is_on_its_host_unless_given(self):
        with patch.object(devices_cli, "appium_reachable", return_value=True), patch.dict("os.environ", {"APPIUM_URL": "http://local:4723"}):
            assert devices_cli._ready_appium_url(parse_args("restart"), self.a15) == "http://192.0.2.20:4723"
            assert devices_cli._ready_appium_url(parse_args("restart", "--appium", "192.0.2.99"), self.a15) == "http://192.0.2.99:4723"
            assert devices_cli._ready_appium_url(parse_args("restart", "--appium", "192.0.2.99"), self.iphone) == "http://192.0.2.99:4723"

    def test_gadget_entry_uses_its_webdriveragent(self):
        with patch.object(devices_cli, "appium_reachable", return_value=True) as reachable, patch.object(devices_cli, "WdaBridge") as bridge:
            assert devices_cli._ready_appium_url(parse_args("restart"), self.iphone) == bridge.return_value.url
        reachable.assert_called_once_with("http://192.0.2.10:8100")
        bridge.assert_called_once_with("http://192.0.2.10:8100")
        with patch.object(devices_cli, "appium_reachable", return_value=False), pytest.raises(RuntimeError, match="WebDriverAgent not reachable at http://192.0.2.10:8100"):
            devices_cli._ready_appium_url(parse_args("restart"), self.iphone)

    @pytest.mark.parametrize(("command", "run"), [("test-agent", "cmd_test_agent"), ("test-integration", "cmd_test_integration")])
    def test_unreachable_entry_fails_while_the_others_run(self, command, run, capsys):
        self.a15.state = "offline (no adb server at 192.0.2.20:5038)"
        with (
            patch.object(devices_cli, "_select_devices", return_value=[self.a16, self.a15]),
            patch.object(devices_cli, "_android_installed_apps", return_value=set()),
            patch.object(devices_cli, "appium_reachable", return_value=True),
            patch("subprocess.run", return_value=MagicMock(returncode=0, stdout="passed\n")) as subprocess_run,
        ):
            assert getattr(devices_cli, run)(parse_args(command, "-a"), []) == 1
        subprocess_run.assert_called_once()
        output = capsys.readouterr().out
        assert "not reachable: offline (no adb server at 192.0.2.20:5038)" in output
        assert "passed  a16-arm64" in output and "FAILED  a15-arm64" in output

    def test_prepare_runs_once_per_adb_server(self):
        second = _devices._android_device("second", "emulator-5556", adb_server="192.0.2.20:5037", configured=True)
        second.state = "ready"
        with (
            patch.object(devices_cli, "_select_devices", return_value=[self.a16, self.a15, second]),
            patch("subprocess.run", return_value=MagicMock(returncode=0)) as run,
        ):
            assert devices_cli.cmd_prepare(parse_args("prepare")) == 0
        assert [(call.args[0][2:], call.kwargs["env"]["ADB_SERVER_SOCKET"]) for call in run.call_args_list] == [
            (["-s", "emulator-5554", "-s", "emulator-5556"], "tcp:192.0.2.20:5037"),
            (["-s", "R5CT10"], "tcp:192.0.2.20:5038"),
        ]

    def test_install_runs_on_android_devices_at_the_same_time(self, tmp_path, capsys):
        (tmp_path / "dist").mkdir()
        (tmp_path / "dist" / "value-passing-java.apk").write_bytes(b"apk")
        both_started = threading.Barrier(2, timeout=10)

        def install(device, *_args, **_kwargs):
            both_started.wait()
            if device is self.a15:
                raise subprocess.TimeoutExpired("adb", 300)
            return True

        with (
            patch.object(devices_cli, "ANDROID_TARGET_APPS_DIR", tmp_path),
            patch.object(devices_cli, "_split_app_targets", return_value=([self.a16, self.a15], [], ["value-passing-java"], [], [])),
            patch.object(devices_cli, "_install_android_app", side_effect=install),
        ):
            assert devices_cli.cmd_install(parse_args("install")) == 1
        output = capsys.readouterr().out
        assert "ready   a16-arm64" in output
        assert "FAILED  a15-arm64" in output

    def test_install_reports_an_unreachable_entry_as_failed(self, capsys):
        self.a16.state = "offline (emulator-5554 not attached)"
        with patch.object(devices_cli, "_select_devices", return_value=[self.a16]), pytest.raises(SystemExit) as exit_info:
            devices_cli.cmd_install(parse_args("install"))
        assert exit_info.value.code == 1
        assert "a16-arm64: not reachable: offline (emulator-5554 not attached)" in capsys.readouterr().err

    def test_probe_tells_a_missing_adb_server_from_a_missing_device(self):
        with patch.object(_devices, "tcp_reachable", return_value=False):
            assert _devices.probe_configured_devices([self.a16])[0].state == "offline (no adb server at 192.0.2.20:5037)"
        with patch.object(_devices, "tcp_reachable", return_value=True), patch.object(_devices, "adb_devices", return_value=[("emulator-5556", "device")]):
            assert _devices.probe_configured_devices([self.a16])[0].state == "offline (emulator-5554 not attached)"

    @pytest.mark.parametrize(
        ("gadget_state", "wda_ready", "state"),
        [
            ("ready (Gadget)", True, "ready (app open)"),
            ("ready (Gadget)", False, "ready (app open, no WebDriverAgent)"),
            ("offline (port closed)", True, "ready (app closed)"),
            ("offline (port closed)", False, "offline (no WebDriverAgent)"),
            ("unresponsive (timeout)", True, "unresponsive (timeout)"),
            ("unresponsive (timeout)", False, "unresponsive (timeout), no WebDriverAgent"),
        ],
    )
    def test_state_of_a_gadget_entry_tells_a_closed_app_from_an_unreachable_device(self, gadget_state, wda_ready, state):
        def probe_gadget(device):
            device.state = gadget_state

        with patch.object(_devices, "probe_remote_frida", side_effect=probe_gadget), patch.object(_devices, "appium_reachable", return_value=wda_ready) as reachable:
            assert _devices.probe_configured_devices([self.iphone])[0].state == state
        reachable.assert_called_once_with("http://192.0.2.10:8100")


class TestWdaBridge:
    @pytest.fixture(scope="class")
    @classmethod
    def running_bridge(cls):
        calls: list[tuple[str, str, object]] = []

        class FakeWda(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def _answer(self):
                raw = self.rfile.read(int(self.headers.get("Content-Length") or 0))
                calls.append((self.command, self.path, json.loads(raw) if raw else None))
                status, value = {
                    "/session": (200, {"sessionId": "S1", "capabilities": {"device": "iphone"}}),
                    "/wda/activeAppInfo": (200, {"bundleId": "a.b", "pid": 7}),
                    "/session/S1/element": (404, {"error": "no such element"}),
                }.get(self.path, (200, None))
                self.send_response(status)
                self.end_headers()
                self.wfile.write(json.dumps({"value": value}).encode())

            do_GET = do_POST = do_DELETE = _answer

        server = ThreadingHTTPServer(("127.0.0.1", 0), FakeWda)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        bridge = _wda_bridge.WdaBridge(f"http://127.0.0.1:{server.server_address[1]}")
        yield bridge, calls
        for running in (bridge, server):
            running.shutdown()
            running.server_close()

    @pytest.fixture
    def calls(self, running_bridge):
        self.bridge, calls = running_bridge
        calls.clear()
        return calls

    def request(self, method: str, path: str, body: object = None):
        response = urllib3.request(method, self.bridge.url + path, json=body, timeout=5)
        return response.status, response.json()

    def test_session_drops_the_capabilities_of_appium(self, calls):
        status, result = self.request("POST", "/session", {"capabilities": {"alwaysMatch": {"appium:udid": "X"}}})
        assert (status, result["value"]["sessionId"]) == (200, "S1")
        assert calls == [("POST", "/session", {"capabilities": {"alwaysMatch": {"shouldWaitForQuiescence": False}}})]

    @pytest.mark.parametrize(
        ("script", "action"),
        [
            ("mobile: terminateApp", "terminate"),
            ("mobile: activateApp", "activate"),
        ],
    )
    def test_starts_and_stops_apps(self, calls, script, action):
        body = {"script": script, "args": [{"appId": "a.b", "bundleId": "a.b"}]}
        assert self.request("POST", "/session/S1/execute/sync", body)[0] == 200
        assert calls == [("POST", f"/session/S1/wda/apps/{action}", {"bundleId": "a.b"})]

    def test_reads_the_active_app_and_rejects_unknown_scripts(self, calls):
        assert self.request("POST", "/session/S1/execute/sync", {"script": "mobile: activeAppInfo", "args": []})[1]["value"]["pid"] == 7
        status, result = self.request("POST", "/session/S1/execute/sync", {"script": "mobile: shake", "args": []})
        assert (status, result["value"]["error"]) == (404, "unknown command")
        assert calls == [("GET", "/wda/activeAppInfo", None)]

    def test_passes_other_calls_and_errors_through(self, calls):
        body = {"using": "accessibility id", "value": "Start"}
        assert self.request("POST", "/session/S1/element", body) == (404, {"value": {"error": "no such element"}})
        assert self.request("DELETE", "/session/S1")[0] == 200
        assert calls == [("POST", "/session/S1/element", body), ("DELETE", "/session/S1", None)]

    def test_reports_an_unreachable_webdriveragent(self, calls):
        with patch.object(self.bridge, "wda_url", "http://127.0.0.1:1"):
            status, result = self.request("GET", "/status")
        assert status == 500
        assert "no valid answer from WebDriverAgent at http://127.0.0.1:1" in result["value"]["message"]
