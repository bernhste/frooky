import os
import subprocess
from pathlib import Path

import pytest

TARGET_APP = "value_passing.frooky.target.app"
HOOKS = 'hookCollections:\n  - objcClass: MastgObjcTest\n    hooks: ["-receiveInt:"]\n'
# Calls exit() on the main thread through the app's import, as code of the app does.
END_APP = """
setTimeout(() => {
  const { slot } = Process.mainModule.enumerateImports().find(({ name }) => name === 'exit');
  ObjC.schedule(ObjC.mainQueue, () => new NativeFunction(slot.readPointer(), 'void', ['int'])(3));
}, 1000);
"""
ON_DEVICE = bool(os.environ.get("IOS_FRIDA_DEVICE") or os.environ.get("IOS_FRIDA_HOST")) and not os.environ.get("IOS_IS_SIMULATOR")


@pytest.mark.skipif(ON_DEVICE, reason="the app's device build doesn't import exit(); src/ios/iosSelfTermination.test.ts tests a device")
@pytest.mark.parametrize("platform", ["ios"], indirect=True)
class TestSelfTermination:
    def test_an_app_that_ends_itself_is_reported_with_its_call(self, app_session, frooky_device_args, frooky_attach_args, tmp_path):
        _, pid = app_session(TARGET_APP)
        (tmp_path / "hooks.yaml").write_text(HOOKS, encoding="utf8")
        (tmp_path / "end_app.js").write_text(END_APP, encoding="utf8")

        command = ["frooky", *frooky_device_args, *frooky_attach_args(pid), "-v", "-l", "end_app.js", "-o", "output.json", "hooks.yaml"]
        output = subprocess.run(command, cwd=tmp_path, capture_output=True, text=True, timeout=60, check=False).stdout

        assert "The app tries to end itself: exit(3)" in output, output
        assert "Session detached" in output, output


SELF_TERMINATING_APP = "self-terminating"
SCRIPTS = Path(__file__).parent / "scripts"
BLOCK_KILL = SCRIPTS / "block_kill.js"
OVERRIDE_IS_TAMPERED = SCRIPTS / "override_is_tampered.js"
IS_TAMPERED_HOOK = 'hookCollections:\n  - objcClass: MastgSelfCheck\n    hooks: ["-isTampered"]\n'
KILL_REPORT = "Theapptriestoenditself:kill("
EXIT_REPORT = "Theapptriestoenditself:exit(1)"


def _without_whitespace(output):
    # The terminal output wraps long lines, also inside a symbol.
    return "".join(output.split())


def _is_tampered_event(value):
    return {"objcClass": "MastgSelfCheck", "method": "isTampered", "returnValue": {"value": value}}


@pytest.mark.parametrize("platform", ["ios"], indirect=True)
class TestUserScriptsInASelfTerminatingApp:
    def test_reports_the_kill_that_ends_the_app(self, run_frooky_until_start_ends_app):
        output, code = run_frooky_until_start_ends_app(IS_TAMPERED_HOOK, SELF_TERMINATING_APP, frooky_args=["-v"])

        assert code == 1, output
        report = _without_whitespace(output)
        assert KILL_REPORT in report, output
        assert "endWithKill" in report, output
        assert EXIT_REPORT not in report, output

    def test_native_script_stops_the_kill(self, run_frooky_until_start_ends_app, find_matched_events):
        output, code = run_frooky_until_start_ends_app(IS_TAMPERED_HOOK, SELF_TERMINATING_APP, user_scripts=[BLOCK_KILL], frooky_args=["-v"])

        assert code == 1, output
        report = _without_whitespace(output)
        # frooky reports the attempt, also if the script stops it.
        assert KILL_REPORT in report, output
        assert EXIT_REPORT in report, output
        assert "MastgTest.mastgTest" in report, output
        assert len(find_matched_events(_is_tampered_event(True))) == 1, output

    def test_scripts_stop_all_checks_and_the_hook_on_the_replaced_method_records_its_call(self, run_frooky, find_matched_events, tmp_path):
        run_frooky(IS_TAMPERED_HOOK, SELF_TERMINATING_APP, user_scripts=[BLOCK_KILL, OVERRIDE_IS_TAMPERED], frooky_args=["-v"])

        output = (tmp_path / "frooky.log").read_text(encoding="utf8")
        report = _without_whitespace(output)
        assert KILL_REPORT in report, output
        assert EXIT_REPORT not in report, output
        assert len(find_matched_events(_is_tampered_event(False))) == 1, output
