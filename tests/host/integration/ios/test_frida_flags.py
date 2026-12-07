"""frooky's target options on iOS (beta). In the iOS Simulator, `-f` launches the app with `xcrun simctl` and
attaches to it, as Frida can't spawn simulator apps; `-N` finds a running app through `simctl` too."""

import os
import textwrap

import pytest

IOS_FRIDA_TARGET = os.environ.get("IOS_FRIDA_TARGET")
TARGET_APP = "value-passing"
APP_ID = os.environ.get("IOS_APP_BUNDLE_ID") or "value_passing.frooky.target.app"
HOOK_FILE = textwrap.dedent("""\
    hookCollections:
      - objcClass: MastgObjcTest
        hooks:
          - "-receiveString:"
    """)


SWIFT_HOOK_FILE = textwrap.dedent("""\
    hookCollections:
      - swiftStruct: MastgTest
        hooks:
          - passString(_:)
    """)


@pytest.fixture
def hook_file(tmp_path):
    path = tmp_path / "hooks.yaml"
    path.write_text(HOOK_FILE, encoding="utf8")
    return path


@pytest.fixture
def running_app(app_session):
    _, pid = app_session(APP_ID)
    return pid


def _ready(output, code):
    assert "Hooks ready: 1 hooked" in output, output
    assert "ios support is in beta" in output
    assert code in (0, 130, -2), output


@pytest.mark.parametrize("platform", ["ios"], indirect=True)
class TestFridaFlagsIos:
    @pytest.mark.skipif(bool(IOS_FRIDA_TARGET), reason="Frida Gadget targets attach by name (-n Gadget), not PID")
    def test_attach_pid_flag(self, running_app, hook_file, run_frooky_until_ready, frooky_device_args):
        _ready(*run_frooky_until_ready([*frooky_device_args, "-p", str(running_app), str(hook_file)]))

    @pytest.mark.skipif(bool(IOS_FRIDA_TARGET), reason="Frida Gadget targets attach by name (-n Gadget), not bundle identifier")
    def test_attach_identifier_flag(self, running_app, hook_file, run_frooky_until_ready, frooky_device_args):
        _ready(*run_frooky_until_ready([*frooky_device_args, "-N", APP_ID, str(hook_file)]))

    @pytest.mark.skipif(not IOS_FRIDA_TARGET, reason="only for Frida Gadget targets (IOS_FRIDA_TARGET)")
    def test_attach_name_flag(self, running_app, hook_file, run_frooky_until_ready, frooky_device_args):
        _ready(*run_frooky_until_ready([*frooky_device_args, "-n", IOS_FRIDA_TARGET, str(hook_file)]))

    @pytest.mark.skipif(bool(IOS_FRIDA_TARGET), reason="spawn (-f) is not supported with a Frida Gadget target")
    def test_spawn_flag(self, hook_file, run_frooky_until_ready, frooky_device_args):
        # frooky launches the app with `simctl launch --terminate-running-process`, which ends a running one
        _ready(*run_frooky_until_ready([*frooky_device_args, "-f", APP_ID, str(hook_file)]))

    def test_spawn_flag_with_a_swift_hook(self, run_frooky_spawn, find_matched_events):
        # the Swift bridge reads the app's Swift types once, when the agent loads. In the simulator the app runs by then;
        # on a device, Frida spawns it and the agent loads before the app's code runs
        run_frooky_spawn(SWIFT_HOOK_FILE, TARGET_APP, press_start=True)

        [event] = find_matched_events({"swiftType": "MASTestApp.MastgTest", "method": "passString"})
        assert event["argsIn"] == [{"type": "Swift.String", "value": "Test String"}]
