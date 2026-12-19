from __future__ import annotations

import argparse
import importlib.util
import socket
import sys
import tempfile
import threading
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest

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

spec_cli = importlib.util.spec_from_file_location("devices_cli", SCRIPTS / "devices.py")
assert spec_cli and spec_cli.loader
devices_cli = importlib.util.module_from_spec(spec_cli)
sys.modules["devices_cli"] = devices_cli
spec_cli.loader.exec_module(devices_cli)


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
        calls: list[tuple[str, str, object]] = []
        active_bundle = {"bundleId": "value_passing.frooky.target.app"}

        def fake_request(url, method, path, body=None, timeout=60.0):
            calls.append((method, path, body))
            if method == "POST" and path == "/session":
                return 200, {"value": {"sessionId": "sess-1"}}
            if method == "POST" and path.endswith("/appium/device/activate_app"):
                active_bundle["bundleId"] = body["bundleId"]
                return 200, {"value": None}
            if method == "POST" and path.endswith("/execute/sync"):
                return 200, {"value": dict(active_bundle)}
            return 200, {"value": None}

        with (
            patch.object(_devices, "_appium_request", side_effect=fake_request),
            patch.object(_devices, "wait_for_tcp_closed", return_value=True) as wait_closed,
            patch.object(_devices, "wait_for_frida_gadget", return_value=True) as wait_gadget,
            patch.object(_devices, "frida_gadget_bundle_id", return_value="value_passing_release.frooky.target.app") as gadget_id,
        ):
            _devices.appium_restart_app(
                "http://host.docker.internal:4723",
                device,
                "value_passing_release.frooky.target.app",
            )

        session_caps = calls[0][2]["capabilities"]["alwaysMatch"]
        assert session_caps["appium:xcodeOrgId"] == "AB12CD34EF"
        assert session_caps["appium:xcodeSigningId"] == "Apple Development"
        assert session_caps["appium:updatedWDABundleId"] == "frooky.ab12cd34ef.WebDriverAgentRunner"
        assert session_caps["appium:allowProvisioningDeviceRegistration"] is True
        terminated = [body["bundleId"] for _, path, body in calls if path.endswith("/appium/device/terminate_app")]
        assert "value_passing.frooky.target.app" in terminated
        assert "value_passing_release.frooky.target.app" in terminated
        activated = [body["bundleId"] for _, path, body in calls if path.endswith("/appium/device/activate_app")]
        assert activated == ["value_passing_release.frooky.target.app"]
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
        activate_count = 0

        def fake_request(url, method, path, body=None, timeout=60.0):
            nonlocal activate_count
            if method == "POST" and path == "/session":
                return 200, {"value": {"sessionId": "sess-1"}}
            if method == "POST" and path.endswith("/appium/device/activate_app"):
                activate_count += 1
                return 200, {"value": None}
            if method == "POST" and path.endswith("/execute/sync"):
                return 200, {"value": {"bundleId": "value_passing.frooky.target.app"}}
            return 200, {"value": None}

        with (
            patch.object(_devices, "_appium_request", side_effect=fake_request),
            patch.object(_devices, "wait_for_tcp_closed", return_value=True),
            patch.object(_devices, "wait_for_frida_gadget", return_value=True),
            patch.object(
                _devices,
                "frida_gadget_bundle_id",
                side_effect=["value_passing_release.frooky.target.app", "value_passing.frooky.target.app"],
            ) as gadget_id,
        ):
            _devices.appium_restart_app("http://host.docker.internal:4723", device, "value_passing.frooky.target.app")

        assert activate_count == 2
        assert gadget_id.call_count == 2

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
            500,
            "Could not find a driver for automationName 'XCUITest' and platformName 'iOS'",
        )
        assert 'appium driver install "xcuitest@^13"' in err_driver

        no_team_phone = _devices.Device(id="ios-phone", platform="ios", kind="device", frida_mode="gadget")
        assert "Xcode -> Settings -> Accounts" in _devices._format_appium_session_error(no_team_phone, 500, "xcodebuild failed")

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
        apk = tmp_path / "value-passing-java.apk"
        apk.write_bytes(b"apk-bytes")

        with (
            patch.object(devices_cli, "_android_installed_hash", return_value="matching-hash"),
            patch("subprocess.run") as run_mock,
        ):
            assert devices_cli._install_android_app("emulator-5554", "value-passing-java", apk, "matching-hash") is True
            run_mock.assert_not_called()

        with (
            patch.object(devices_cli, "_android_installed_apk_path", side_effect=[None, "/data/app/base.apk"]),
            patch("subprocess.run", return_value=MagicMock(returncode=0, stdout="Success", stderr="")) as run_mock,
        ):
            assert devices_cli._delete_android_app("emulator-5554", "value-passing-java") is True
            run_mock.assert_not_called()
            assert devices_cli._delete_android_app("emulator-5554", "value-passing-java") is True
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
