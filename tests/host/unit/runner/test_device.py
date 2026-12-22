from typing import Any
from unittest.mock import MagicMock, patch

import frida
import pytest

from frooky.runner.device import (
    attach_or_spawn,
    choose_device,
    describe_device,
    describe_target,
    detect_platform,
    get_device,
    get_usb_device,
    runs_in_simulator,
    session_pid,
)
from frooky.runner.options import RunnerOptions


def make_options(**overrides) -> RunnerOptions:
    defaults = {"hook_paths": [], "output_path": "out.json"}
    defaults.update(overrides)
    return RunnerOptions(**defaults)


class TestDescribeTarget:
    def test_attach_name(self):
        options = make_options(attach_name="com.example.app")
        assert describe_target(MagicMock(), options) == "com.example.app"

    def test_attach_identifier(self):
        options = make_options(attach_identifier="com.example.app")
        assert describe_target(MagicMock(), options) == "com.example.app"

    def test_attach_pid(self):
        options = make_options(attach_pid=1234)
        assert describe_target(MagicMock(), options) == "1234"

    def test_spawn(self):
        options = make_options(spawn="/path/to/app")
        assert describe_target(MagicMock(), options) == "/path/to/app (spawned)"

    def test_spawn_launched_and_attached(self):
        options = make_options(spawn="value_passing.frooky.target.app")
        assert describe_target(MagicMock(), options, spawned=False) == "value_passing.frooky.target.app (launched, attached)"

    def test_unknown_target(self):
        options = make_options()
        assert describe_target(MagicMock(), options) == "unknown target"

    def test_attach_frontmost_with_app(self):
        options = make_options(attach_frontmost=True)
        device = MagicMock()
        app = MagicMock(pid=42)
        app.name = "Foo"
        device.get_frontmost_application.return_value = app

        assert describe_target(device, options) == "frontmost application: Foo (PID: 42)"

    def test_attach_frontmost_without_app(self):
        options = make_options(attach_frontmost=True)
        device = MagicMock()
        device.get_frontmost_application.return_value = None

        assert describe_target(device, options) == "frontmost application"


class TestDetectPlatform:
    @pytest.mark.parametrize("os_id", ["android", "ios"])
    def test_supported_platform(self, os_id):
        device = MagicMock()
        device.query_system_parameters.return_value = {"os": {"id": os_id}}

        assert detect_platform(device) == os_id

    @pytest.mark.parametrize("os_id", ["macos", "windows", None])
    def test_unsupported_platform_raises(self, os_id):
        device = MagicMock()
        device.query_system_parameters.return_value = {"os": {"id": os_id}}

        with pytest.raises(RuntimeError, match=f"Platform '{os_id}' is not supported yet"):
            detect_platform(device)


class TestDetectSimulatorPlatform:
    def test_simulator_app_on_a_mac_is_ios(self):
        device = MagicMock()
        device.query_system_parameters.return_value = {"os": {"id": "macos"}}
        with patch("frooky.runner.simulator.is_simulator_process", return_value=True) as is_simulator_process:
            assert detect_platform(device, 4242) == "ios"
        is_simulator_process.assert_called_once_with(device, 4242)

    def test_mac_app_is_not_supported(self):
        device = MagicMock()
        device.query_system_parameters.return_value = {"os": {"id": "macos"}}
        with patch("frooky.runner.simulator.is_simulator_process", return_value=False), pytest.raises(RuntimeError, match="Platform 'macos' is not supported yet"):
            detect_platform(device, 4242)


class TestSessionPid:
    def test_reads_the_pid_of_the_session(self):
        session = MagicMock()
        session._impl.pid = 1234
        assert session_pid(session) == 1234

    def test_none_without_a_pid(self):
        assert session_pid(MagicMock(spec=[])) is None


class TestAttachOrSpawnInSimulator:
    def test_spawn_launches_an_app_of_the_simulator_and_attaches(self):
        device = MagicMock()
        options = make_options(spawn="value_passing.frooky.target.app")
        with (
            patch("frooky.runner.simulator.is_mac", return_value=True),
            patch("frooky.runner.simulator.is_installed", return_value=True),
            patch("frooky.runner.simulator.launch", return_value=4242) as launch,
        ):
            session, spawned_pid = attach_or_spawn(device, options)

        launch.assert_called_once_with("value_passing.frooky.target.app")
        device.spawn.assert_not_called()
        device.attach.assert_called_once_with(4242)
        assert session is device.attach.return_value
        # Running already, so nothing to resume.
        assert spawned_pid is None

    def test_spawn_of_a_mac_app_uses_frida(self):
        device = MagicMock()
        device.spawn.return_value = 77
        with patch("frooky.runner.simulator.is_mac", return_value=True), patch("frooky.runner.simulator.is_installed", return_value=False):
            _, spawned_pid = attach_or_spawn(device, make_options(spawn="/Applications/Calculator.app"))
        device.spawn.assert_called_once_with("/Applications/Calculator.app")
        assert spawned_pid == 77

    def test_attach_identifier_finds_a_running_app_of_the_simulator(self):
        device = MagicMock()
        device.enumerate_applications.return_value = []
        with patch("frooky.runner.simulator.is_mac", return_value=True), patch("frooky.runner.simulator.find_running_app", return_value=4242):
            attach_or_spawn(device, make_options(attach_identifier="value_passing.frooky.target.app"))
        device.attach.assert_called_once_with(4242)

    def test_spawn_retries_attach_when_frida_helper_crashes_during_startup(self):
        device = MagicMock()
        session = MagicMock()
        device.attach.side_effect = [frida.PermissionDeniedError("oops, frida-helper appears to have crashed."), session]
        with (
            patch("frooky.runner.simulator.is_mac", return_value=True),
            patch("frooky.runner.simulator.is_installed", return_value=True),
            patch("frooky.runner.simulator.launch", return_value=4242),
        ):
            result_session, spawned_pid = attach_or_spawn(device, make_options(spawn="value_passing.frooky.target.app"))

        assert result_session is session
        assert spawned_pid is None
        assert device.attach.call_count == 2


class TestAttachOrSpawn:
    def test_attach_frontmost(self):
        options = make_options(attach_frontmost=True)
        device = MagicMock()
        device.get_frontmost_application.return_value = MagicMock(pid=42)
        session = device.attach.return_value

        result_session, spawned_pid = attach_or_spawn(device, options)

        assert result_session is session
        assert spawned_pid is None
        device.attach.assert_called_once_with(42)

    def test_attach_frontmost_none_found_raises(self):
        options = make_options(attach_frontmost=True)
        device = MagicMock()
        device.get_frontmost_application.return_value = None

        with pytest.raises(RuntimeError, match="No frontmost application"):
            attach_or_spawn(device, options)

    def test_attach_name(self):
        options = make_options(attach_name="com.example.app")
        device = MagicMock()
        session = device.attach.return_value

        result_session, spawned_pid = attach_or_spawn(device, options)

        assert result_session is session
        assert spawned_pid is None
        device.attach.assert_called_once_with("com.example.app")

    def test_attach_identifier_matches_running_process(self):
        options = make_options(attach_identifier="com.example.app")
        device = MagicMock()
        matching = MagicMock(identifier="com.example.app", pid=99)
        other = MagicMock(identifier="com.other.app", pid=1)
        device.enumerate_applications.return_value = [other, matching]

        attach_or_spawn(device, options)

        device.attach.assert_called_once_with(99)

    def test_attach_identifier_falls_back_when_not_running(self):
        options = make_options(attach_identifier="com.example.app")
        device = MagicMock()
        not_running = MagicMock(identifier="com.example.app", pid=0)
        device.enumerate_applications.return_value = [not_running]

        attach_or_spawn(device, options)

        device.attach.assert_called_once_with("com.example.app")

    def test_attach_identifier_falls_back_when_not_found(self):
        options = make_options(attach_identifier="com.example.app")
        device = MagicMock()
        device.enumerate_applications.return_value = []

        attach_or_spawn(device, options)

        device.attach.assert_called_once_with("com.example.app")

    def test_attach_identifier_reports_a_failed_attach(self):
        options = make_options(attach_identifier="com.example.app")
        device = MagicMock()
        device.enumerate_applications.return_value = [MagicMock(identifier="com.example.app", pid=99)]
        device.attach.side_effect = frida.PermissionDeniedError("unable to access process with pid 99")

        with pytest.raises(frida.PermissionDeniedError, match="pid 99"):
            attach_or_spawn(device, options)

        device.attach.assert_called_once_with(99)

    def test_attach_identifier_falls_back_when_apps_cannot_be_listed(self):
        options = make_options(attach_identifier="com.example.app")
        device = MagicMock()
        device.enumerate_applications.side_effect = RuntimeError("enumerate error")

        attach_or_spawn(device, options)

        device.attach.assert_called_once_with("com.example.app")

    def test_attach_pid(self):
        options = make_options(attach_pid=4321)
        device = MagicMock()

        attach_or_spawn(device, options)

        device.attach.assert_called_once_with(4321)

    def test_spawn(self):
        options = make_options(spawn="/path/to/app")
        device = MagicMock()
        device.spawn.return_value = 555

        session, spawned_pid = attach_or_spawn(device, options)

        device.spawn.assert_called_once_with("/path/to/app")
        device.attach.assert_called_once_with(555)
        assert spawned_pid == 555
        assert session is device.attach.return_value

    def test_spawn_kills_the_process_when_attaching_fails(self):
        options = make_options(spawn="/path/to/app")
        device = MagicMock()
        device.spawn.return_value = 555
        device.attach.side_effect = frida.ProcessNotRespondingError("timeout")

        with pytest.raises(frida.ProcessNotRespondingError):
            attach_or_spawn(device, options)

        device.kill.assert_called_once_with(555)

    def test_no_target_raises(self):
        options = make_options()
        device = MagicMock()

        with pytest.raises(RuntimeError, match="No target specified"):
            attach_or_spawn(device, options)


def make_device(device_id: str, device_type: str = "usb") -> Any:
    device = MagicMock(id=device_id, type=device_type)
    device.name = f"Device {device_id}"
    device.query_system_parameters.return_value = {"os": {"id": "android", "name": "Android", "version": "15"}, "api-level": 35}
    return device


class TestDescribeDevice:
    def test_android_version_and_api_level(self):
        assert describe_device(make_device("emulator-5554")) == "Android 15, API 35 (emulator-5554)"

    def test_without_system_parameters(self):
        device = make_device("emulator-5554")
        device.query_system_parameters.side_effect = frida.ServerNotRunningError("unable to connect")

        assert describe_device(device) == "Device emulator-5554 (emulator-5554)"


def make_manager(*devices):
    def find(matches):
        for device in devices:
            if matches(device):
                return device
        raise frida.InvalidArgumentError("device not found")

    manager = MagicMock()
    manager.enumerate_devices.return_value = list(devices)
    manager.get_device_by_id.side_effect = lambda device_id, timeout: find(lambda device: device.id == device_id)
    manager.get_device_by_type.side_effect = lambda device_type, timeout: find(lambda device: device.type == device_type)
    return manager


@pytest.fixture
def use_managers(monkeypatch):
    def _use(first, retry=None):
        monkeypatch.setattr("frida.get_device_manager", lambda: first)
        monkeypatch.setattr("frida.DeviceManager", lambda: retry or pytest.fail("must not retry"))

    return _use


class TestDeviceLookupRetry:
    def test_found_device_needs_no_retry(self, use_managers):
        device = make_device("emulator-5554")
        use_managers(make_manager(device))

        assert get_device(make_options(device_id="emulator-5554")) is device

    def test_by_id_retries_with_a_new_manager(self, use_managers):
        device = make_device("emulator-5554")
        use_managers(make_manager(), retry=make_manager(device))

        assert get_device(make_options(device_id="emulator-5554")) is device

    def test_usb_retries_and_lists_the_devices_of_the_new_manager(self, use_managers):
        first, second = make_device("emulator-5554"), make_device("emulator-5556")
        use_managers(make_manager(), retry=make_manager(first, second))

        assert get_device(make_options(use_usb=True), choose=lambda devices: devices[1]) is second

    def test_unknown_device_fails_after_the_retry(self, use_managers):
        use_managers(make_manager(), retry=make_manager())

        with pytest.raises(frida.InvalidArgumentError, match="device not found"):
            get_device(make_options(device_id="missing"))


class TestGetUsbDevice:
    def test_single_usb_device_is_used_without_asking(self, use_managers):
        usb = make_device("emulator-5554")
        use_managers(make_manager(make_device("local", "local"), usb))

        assert get_usb_device(choose=lambda _: pytest.fail("must not ask")) is usb

    def test_asks_when_several_usb_devices_are_attached(self, use_managers):
        first, second = make_device("emulator-5554"), make_device("emulator-5556")
        use_managers(make_manager(second, make_device("local", "local"), first))
        offered = []

        def choose(devices):
            offered.extend(devices)
            return devices[1]

        assert get_usb_device(choose=choose) is second
        assert offered == [first, second]


class TestChooseDevice:
    @pytest.fixture(autouse=True)
    def tty(self, monkeypatch):
        monkeypatch.setattr("sys.stdin.isatty", lambda: True)

    def test_by_number(self, capsys):
        devices = [make_device("emulator-5554"), make_device("emulator-5556")]

        assert choose_device(devices, prompt=lambda _: "1") is devices[0]
        assert "2) Android 15, API 35 (emulator-5556)" in capsys.readouterr().err

    def test_by_id(self):
        devices = [make_device("emulator-5554"), make_device("emulator-5556")]

        assert choose_device(devices, prompt=lambda _: "emulator-5556") is devices[1]

    def test_asks_again_on_invalid_answer(self):
        devices = [make_device("emulator-5554"), make_device("emulator-5556")]
        answers = iter(["", "3", "foo", "2"])

        assert choose_device(devices, prompt=lambda _: next(answers)) is devices[1]

    def test_end_of_input_raises(self):
        def prompt(_):
            raise EOFError

        with pytest.raises(RuntimeError, match="No device chosen"):
            choose_device([make_device("a"), make_device("b")], prompt=prompt)

    def test_without_terminal_lists_devices_and_raises(self, monkeypatch):
        monkeypatch.setattr("sys.stdin.isatty", lambda: False)

        with pytest.raises(RuntimeError, match="-s/-D") as exc_info:
            choose_device([make_device("emulator-5554"), make_device("emulator-5556")], prompt=lambda _: pytest.fail("must not ask"))
        assert "emulator-5556" in str(exc_info.value)


class TestGetRemoteDevice:
    def test_passes_certificate_and_token(self):
        with patch("frida.get_device_manager") as manager:
            get_device(make_options(host="10.0.0.2", certificate="server.pem", token="secret"))
        manager.return_value.add_remote_device.assert_called_once_with("10.0.0.2", certificate="server.pem", token="secret")


@pytest.mark.parametrize(("payload", "expected"), [("simulator", True), ("device", False), (None, False)])
def test_runs_in_simulator(payload, expected):
    script = MagicMock()
    message = {"type": "error"} if payload is None else {"type": "send", "payload": payload}
    script.load.side_effect = lambda: script.on.call_args.args[1](message, None)
    session = MagicMock()
    session.create_script.return_value = script

    assert runs_in_simulator(session) == expected
    script.unload.assert_called_once()
