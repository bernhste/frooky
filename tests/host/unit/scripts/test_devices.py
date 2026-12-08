from __future__ import annotations

import importlib.util
import sys
from pathlib import Path
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[4] / "scripts"
if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))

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
    def test_passes_xcode_org_id_and_waits_for_gadget_port_transition(self):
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

        def fake_request(url, method, path, body=None, timeout=60.0):
            calls.append((method, path, body))
            if method == "POST" and path == "/session":
                return 200, {"value": {"sessionId": "sess-1"}}
            return 200, {"value": None}

        with (
            patch.object(_devices, "_appium_request", side_effect=fake_request),
            patch.object(_devices, "wait_for_tcp_closed", return_value=True) as wait_closed,
            patch.object(_devices, "wait_for_tcp", return_value=True) as wait_open,
        ):
            _devices.appium_restart_app("http://host.docker.internal:4723", device, "value_passing.frooky.target.app")

        session_caps = calls[0][2]["capabilities"]["alwaysMatch"]
        assert session_caps["appium:xcodeOrgId"] == "AB12CD34EF"
        assert session_caps["appium:xcodeSigningId"] == "Apple Development"
        wait_closed.assert_called_once_with("192.168.1.50:27042")
        wait_open.assert_called_once_with("192.168.1.50:27042", timeout=_devices.GADGET_PORT_TIMEOUT)


class TestSyncIosDevices:
    def test_defaults_gadget_address_to_localhost_and_installs_into_simulator_udid(self):
        sim = _devices.Device(
            id="ios-simulator",
            platform="ios",
            kind="simulator",
            frida_mode="local",
            appium_udid="SIM-UDID-1234",
        )
        make_calls: list[tuple[str, str, list[str]]] = []

        def fake_make_ios(target, app, make_vars, capture=False):
            make_calls.append((target, app, list(make_vars)))
            return type("Res", (), {"returncode": 0, "stdout": "", "stderr": ""})()

        with patch.object(devices_cli, "_make_ios", side_effect=fake_make_ios):
            results = devices_cli._sync_ios_devices(
                [sim],
                ["value-passing"],
                clean=False,
                force_gadget=True,
                gadget_address="127.0.0.1",
                gadget_port=27042,
                cli_team_id=None,
            )

        assert results == {"ios-simulator": True}
        assert make_calls == [
            ("build", "value-passing", ["PLATFORM=simulator", "GADGET=1", "GADGET_ADDRESS=127.0.0.1", "GADGET_PORT=27042"]),
            ("install", "value-passing", ["PLATFORM=simulator", "SIM_UDID=SIM-UDID-1234"]),
        ]


class TestAgentTestCommand:
    def test_keeps_default_suite_paths_when_only_option_flags_are_passed(self):
        android = _devices.Device(id="emulator-5554", platform="android", kind="emulator", frida_mode="server")
        ios_local = _devices.Device(id="SIM-UDID", platform="ios", kind="simulator", frida_mode="local", bundle_id="value_passing.frooky.target.app")
        ios_gadget = _devices.Device(id="ios-sim", platform="ios", kind="simulator", frida_mode="gadget", frida_host="127.0.0.1:27042")

        with patch.object(devices_cli, "_android_installed_apps", return_value={devices_cli.AOSP_DIALER}):
            cmd_a, env_a, _ = devices_cli._agent_test_command(android, "http://127.0.0.1:4723", extra_args=["-o", "test-results-agent-android.json"])
        cmd_l, _, _ = devices_cli._agent_test_command(ios_local, "http://127.0.0.1:4723", extra_args=["-o", "test-results-agent-ios.json"])
        cmd_g, _, _ = devices_cli._agent_test_command(ios_gadget, "http://127.0.0.1:4723", extra_args=["-o", "report.json"], restart_gadget=False)

        assert cmd_a == ["npm", "run", "test:android", "--", "-D", "emulator-5554", "-o", "test-results-agent-android.json"]
        assert env_a["FRIDA_TEST_APP"] == devices_cli.AOSP_DIALER
        assert cmd_l == ["npm", "run", "test:ios:simulator", "--", "-o", "test-results-agent-ios.json"]
        assert cmd_g == ["npx", "frida-test", "-H", "127.0.0.1:27042", "-n", "Gadget", "-o", "report.json", *devices_cli.IOS_AGENT_TEST_PATHS]

    def test_switches_to_explicit_paths_when_positional_test_paths_are_passed(self):
        android = _devices.Device(id="emulator-5554", platform="android", kind="emulator", frida_mode="server")

        with patch.object(devices_cli, "_android_installed_apps", return_value={devices_cli.GOOGLE_DIALER}):
            cmd, _, _ = devices_cli._agent_test_command(android, "http://127.0.0.1:4723", extra_args=["-o", "report.json", "./src/shared"])

        assert cmd == ["npm", "run", "frida-test:android", "--", "-D", "emulator-5554", "-o", "report.json", "./src/shared"]
