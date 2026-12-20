from __future__ import annotations

import subprocess
from pathlib import Path

import pytest

TARGET_APP = "self-terminating"
PACKAGE = "self_terminating.frooky.target.app"
SCRIPTS = Path(__file__).parent / "scripts"
BLOCK_KILL = SCRIPTS / "block_kill.js"
OVERRIDE_IS_TAMPERED = SCRIPTS / "override_is_tampered.js"

# SelfCheck.isTampered() isn't hooked: a Java method has one replacement, so frooky's hook would replace the script's.
HOOKS = """\
hookCollections:
  - module: libselfCheck.so
    hooks:
      - symbol: is_tampered
        returns: int
  - javaClass: org.owasp.mastestapp.MainActivity
    hooks:
      - onCreate
"""
KILL_REPORT = "The app tries to end itself: kill("
# Matches _exit(1), which System.exit() calls on Android 15 and 16, and exit(1).
EXIT_REPORT = "exit(1)"


@pytest.fixture
def run_frooky_until_app_ends_itself(frooky_device_args, tmp_path):
    def _run(*user_scripts):
        (tmp_path / "hooks.yaml").write_text(HOOKS, encoding="utf-8")
        script_args = [arg for script in user_scripts for arg in ("-l", str(script))]
        command = ["frooky", *frooky_device_args, "-f", PACKAGE, "-v", *script_args, "-o", "output.json", "hooks.yaml"]
        result = subprocess.run(command, cwd=tmp_path, capture_output=True, text=True, timeout=60, check=False)
        assert result.returncode == 1, result.stdout
        assert "Session detached" in result.stdout, result.stdout
        return result.stdout

    return _run


@pytest.mark.parametrize("platform", ["android"], indirect=True)
class TestSelfTermination:
    def test_reports_the_native_check_that_ends_the_app(self, run_frooky_until_app_ends_itself):
        output = run_frooky_until_app_ends_itself()

        assert KILL_REPORT in output, output
        assert "check_on_load" in output, output
        assert EXIT_REPORT not in output, output

    def test_native_script_stops_the_check_of_a_library_constructor(self, run_frooky_until_app_ends_itself):
        output = run_frooky_until_app_ends_itself(BLOCK_KILL)

        # frooky reports the attempt, also if the script stops it.
        assert KILL_REPORT in output, output
        assert EXIT_REPORT in output, output
        assert "SelfTerminatingApplication.onCreate" in output, output

    def test_scripts_stop_all_checks_and_the_hooks_record_events(self, run_frooky_spawn, find_matched_events, tmp_path):
        run_frooky_spawn(HOOKS, TARGET_APP, user_scripts=[BLOCK_KILL, OVERRIDE_IS_TAMPERED], frooky_args=["-v"])

        output = (tmp_path / "frooky.log").read_text(encoding="utf-8")
        assert KILL_REPORT in output, output
        assert EXIT_REPORT not in output, output
        assert len(find_matched_events({"symbol": "is_tampered", "returnValue": {"value": 1}})) == 1
        assert len(find_matched_events({"javaClass": "org.owasp.mastestapp.MainActivity", "method": "onCreate"})) == 1
