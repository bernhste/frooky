import subprocess
from unittest.mock import MagicMock, patch

import frida
import pytest

from frooky.runner import simulator


def completed(stdout: str = "", returncode: int = 0) -> subprocess.CompletedProcess:
    return subprocess.CompletedProcess(args=[], returncode=returncode, stdout=stdout, stderr="")


class TestIsMac:
    def test_local_macos_device(self):
        device = MagicMock(type="local")
        device.query_system_parameters.return_value = {"os": {"id": "macos"}}
        assert simulator.is_mac(device)

    @pytest.mark.parametrize(("device_type", "os_id"), [("usb", "macos"), ("local", "linux"), ("usb", "ios")])
    def test_other_devices(self, device_type, os_id):
        device = MagicMock(type=device_type)
        device.query_system_parameters.return_value = {"os": {"id": os_id}}
        assert not simulator.is_mac(device)


class TestIsSimulatorProcess:
    def test_app_in_the_data_of_a_simulator(self):
        process = MagicMock(parameters={"path": "/Users/me/Library/Developer/CoreSimulator/Devices/ABC/data/Containers/Bundle/Application/X/MASTestApp.app/MASTestApp"})
        device = MagicMock()
        device.enumerate_processes.return_value = [process]
        assert simulator.is_simulator_process(device, 4242)
        device.enumerate_processes.assert_called_once_with(pids=[4242], scope="full")

    def test_mac_app(self):
        device = MagicMock()
        device.enumerate_processes.return_value = [MagicMock(parameters={"path": "/System/Applications/Calculator.app/Contents/MacOS/Calculator"})]
        assert not simulator.is_simulator_process(device, 4242)

    def test_process_that_is_gone(self):
        device = MagicMock()
        device.enumerate_processes.side_effect = RuntimeError("gone")
        assert not simulator.is_simulator_process(device, 4242)


@patch("shutil.which", return_value="/usr/bin/xcrun")
class TestSimctl:
    def test_launch_returns_the_pid(self, _which):
        with patch("subprocess.run", return_value=completed("value_passing.frooky.target.app: 4242\n")) as run:
            assert simulator.launch("value_passing.frooky.target.app") == 4242
        assert run.call_args.args[0] == ["/usr/bin/xcrun", "simctl", "launch", "--terminate-running-process", "booted", "value_passing.frooky.target.app"]

    def test_launch_that_fails_raises(self, _which):
        with patch("subprocess.run", return_value=completed(returncode=1)):
            with pytest.raises(RuntimeError, match="Could not launch"):
                simulator.launch("missing.app")

    def test_is_installed(self, _which):
        with patch("subprocess.run", return_value=completed("/path/to/MASTestApp.app\n")):
            assert simulator.is_installed("value_passing.frooky.target.app")
        with patch("subprocess.run", return_value=completed(returncode=2)):
            assert not simulator.is_installed("missing.app")

    def test_find_running_app(self, _which):
        listing = "PID\tStatus\tLabel\n4242\t0\tUIKitApplication:value_passing.frooky.target.app[8c1e][rb-legacy]\n-\t0\tcom.apple.other\n"
        with patch("subprocess.run", return_value=completed(listing)):
            assert simulator.find_running_app("value_passing.frooky.target.app") == 4242
            assert simulator.find_running_app("value_passing") is None


def test_no_xcode_means_no_simulator():
    with patch("shutil.which", return_value=None):
        assert not simulator.is_installed("value_passing.frooky.target.app")
        assert simulator.find_running_app("value_passing.frooky.target.app") is None


class TestBundleIdIsNoOption:
    def test_is_installed_does_not_run_simctl(self):
        with patch("subprocess.run") as run:
            assert not simulator.is_installed("--help")
        run.assert_not_called()

    def test_launch_raises(self):
        with patch("subprocess.run") as run:
            with pytest.raises(RuntimeError, match="Not a bundle ID"):
                simulator.launch("-x")
        run.assert_not_called()


class TestAttach:
    def test_retries_when_frida_helper_crashes_during_bootstrap(self):
        device = MagicMock()
        session = MagicMock()
        crash = frida.PermissionDeniedError("oops, frida-helper appears to have crashed.")
        device.attach.side_effect = [crash, crash, session]

        messages = []

        assert simulator.attach(device, 4242, timeout=1.0, delay=0.005, log=messages.append) is session
        assert device.attach.call_count == 3
        assert messages == ["Attached to PID 4242 after frida-helper crashed 2x while the simulator app was starting"]

    def test_logs_nothing_when_the_first_attach_succeeds(self):
        device = MagicMock()
        messages = []

        simulator.attach(device, 4242, log=messages.append)
        assert messages == []

    def test_propagates_non_helper_errors_immediately(self):
        device = MagicMock()
        device.attach.side_effect = frida.ProcessNotFoundError("unable to find process with pid 4242")

        with pytest.raises(frida.ProcessNotFoundError):
            simulator.attach(device, 4242, timeout=1.0, delay=0.5)
        assert device.attach.call_count == 1

    def test_raises_when_frida_helper_keeps_crashing_past_timeout(self):
        device = MagicMock()
        device.attach.side_effect = frida.PermissionDeniedError("oops, frida-helper appears to have crashed.")

        with pytest.raises(frida.PermissionDeniedError, match="frida-helper"):
            simulator.attach(device, 4242, timeout=0.05, delay=0.005)
        assert device.attach.call_count >= 2
