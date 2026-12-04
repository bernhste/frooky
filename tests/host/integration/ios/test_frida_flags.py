"""frooky's target options on iOS (beta). In the iOS Simulator, `-f` launches the app with `xcrun simctl` and
attaches to it, as Frida can't spawn simulator apps; `-N` finds a running app through `simctl` too."""

import textwrap

import pytest

TARGET_APP = "value-passing"
APP_ID = "value_passing.frooky.target.app"
HOOK_FILE = textwrap.dedent("""\
    hookCollections:
      - objcClass: MastgObjcTest
        hooks:
          - "-receiveString:"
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
    def test_attach_pid_flag(self, running_app, hook_file, run_frooky_until_ready, frooky_device_args):
        _ready(*run_frooky_until_ready([*frooky_device_args, "-p", str(running_app), str(hook_file)]))

    def test_attach_identifier_flag(self, running_app, hook_file, run_frooky_until_ready, frooky_device_args):
        _ready(*run_frooky_until_ready([*frooky_device_args, "-N", APP_ID, str(hook_file)]))

    def test_spawn_flag(self, hook_file, run_frooky_until_ready, frooky_device_args):
        # frooky launches the app with `simctl launch --terminate-running-process`, which ends a running one
        _ready(*run_frooky_until_ready([*frooky_device_args, "-f", APP_ID, str(hook_file)]))
