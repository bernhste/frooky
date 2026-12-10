from __future__ import annotations

import importlib.util
import socket
import sys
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


class TestConfiguredDevices:
    def test_loads_team_id_and_strips_angle_bracket_placeholders(self, tmp_path):
        cfg = tmp_path / ".frooky-devices.yaml"
        cfg.write_text(
            "devices:\n"
            "  - id: ios-sim\n"
            "    platform: ios\n"
            "    kind: simulator\n"
            "    fridaMode: gadget\n"
            "    fridaHost: host.docker.internal:27042\n"
            "    appiumUdid: <IOS_SIMULATOR_UDID>\n"
            "    teamId: <APPLE_TEAM_ID>\n"
            "  - id: ios-phone\n"
            "    platform: ios\n"
            "    kind: device\n"
            "    fridaMode: gadget\n"
            "    fridaHost: 192.168.1.50:27042\n"
            "    appiumUdid: 00008110-0011223344556677\n"
            "    teamId: AB12CD34EF\n",
            encoding="utf-8",
        )

        sim, phone = _devices.load_configured_devices(cfg, probe=False)

        assert sim.appium_udid is None
        assert sim.team_id is None
        assert phone.appium_udid == "00008110-0011223344556677"
        assert phone.team_id == "AB12CD34EF"
        env = devices_cli._integration_env(phone, "http://host.docker.internal:4723")
        assert env["IOS_TEAM_ID"] == "AB12CD34EF"
        assert env["IOS_FRIDA_HOST"] == "192.168.1.50:27042"
        assert env["IOS_FRIDA_TARGET"] == "Gadget"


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

    def test_http_discovery_server_discovers_and_enriches_offline_gadget_targets(self, tmp_path):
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
                "id": "PHONE-UDID-1",
                "kind": "device",
                "name": "iPhone 15",
                "os_version": "18.2",
                "arch": "arm64e",
                "state": "connected",
                "udid": "PHONE-UDID-1",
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
                cfg = tmp_path / ".frooky-devices.yaml"
                cfg.write_text(
                    "devices:\n  - id: ios-simulator\n    platform: ios\n    kind: simulator\n    fridaMode: gadget\n    fridaHost: 127.0.0.1:27042\n    appiumUdid: <IOS_SIMULATOR_UDID>\n",
                    encoding="utf-8",
                )
                with (
                    patch.dict("os.environ", {"IOS_DISCOVERY_URL": url}, clear=False),
                    patch.object(_devices.shutil, "which", return_value=None),
                    patch.object(_devices, "_probe_frida_websocket", return_value="closed"),
                ):
                    unconfigured = _devices.discover_devices(config_path=tmp_path / "missing.yaml", platform="ios")
                    enriched = _devices.discover_devices(config_path=cfg, platform="ios")
            finally:
                server.shutdown()

        assert [(d.id, d.kind, d.frida_mode, d.frida_host, d.state, d.name) for d in unconfigured] == [
            ("SIM-UDID-1", "simulator", "gadget", "127.0.0.1:27042", "booted (gadget offline)", "iPhone 16 Pro"),
            ("PHONE-UDID-1", "device", "gadget", None, "connected (configure fridaHost)", "iPhone 15"),
        ]
        assert [(d.id, d.appium_udid, d.os_version, d.arch, d.state, d.name) for d in enriched] == [
            ("PHONE-UDID-1", "PHONE-UDID-1", "18.2", "arm64e", "connected (configure fridaHost)", "iPhone 15"),
            ("ios-simulator", "SIM-UDID-1", "18.4", "arm64", "booted (gadget offline)", "iPhone 16 Pro"),
        ]
