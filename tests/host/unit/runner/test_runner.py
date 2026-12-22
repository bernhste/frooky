import json
import os
import re
import signal
import threading
from unittest.mock import MagicMock

import frida
import pytest

from frooky.runner import FrookyRunner, RunnerOptions


def make_runner(tmp_path, **overrides) -> FrookyRunner:
    defaults = {"hook_paths": [], "output_path": tmp_path / "output.ndjson"}
    defaults.update(overrides)
    return FrookyRunner(RunnerOptions(**defaults))


class TestFrookyRunnerInit:
    def test_wires_output_writer_to_options_output_path(self, tmp_path):
        runner = make_runner(tmp_path)
        try:
            assert runner.output.output_path == tmp_path / "output.ndjson"
            assert runner.output.event_count == 0
        finally:
            runner._stop_live_terminal()

    def test_stop_live_terminal_does_not_raise(self, tmp_path):
        runner = make_runner(tmp_path)
        runner._stop_live_terminal()

    def test_starts_the_live_terminal_only_in_run(self, tmp_path):
        runner = make_runner(tmp_path)

        assert runner.feed._printer_thread is None


class TestSwiftPreviewNotice:
    @pytest.mark.parametrize(
        ("platform", "collections", "expected"),
        [
            ("ios", ["swiftStruct"], True),
            ("ios", ["objcClass", "swiftClass"], True),
            ("ios", ["objcClass", "module"], False),
            ("android", ["javaClass", "module"], False),
        ],
    )
    def test_only_warns_about_swift_hooks(self, tmp_path, capsys, platform, collections, expected):
        runner = make_runner(tmp_path)
        try:
            runner.platform = platform
            runner._print_swift_preview_notice([{"hookCollections": [{kind: "A", "hooks": ["b"]}]} for kind in collections])

            assert ("Swift support is a preview" in capsys.readouterr().out) is expected
        finally:
            runner._stop_live_terminal()


class TestUpdateStatusLine:
    def test_keeps_long_last_event_for_the_status_bar_to_crop(self, tmp_path):
        runner = make_runner(tmp_path)
        try:
            runner.output.last_event = "x" * 100
            runner.output.event_count = 3
            runner.feed.status = MagicMock()

            runner._update_status_line()

            assert runner.feed.status.call_args.args == (3, "x" * 100)
        finally:
            runner._stop_live_terminal()


class TestOnProgress:
    def test_updates_the_hook_status_in_the_status_bar(self, tmp_path):
        runner = make_runner(tmp_path)
        try:
            runner.feed.console.width = 140
            runner.feed.hook_status(runner._hook_status)
            runner.feed.status(0, "Waiting for events...")

            runner._on_progress({"frooky": "progress", "hooked": 30, "resolving": 4})
            assert "Resolving hooks: 30 hooked" in runner.feed.render_status_bar().plain

            runner._on_progress({"frooky": "progress", "hooked": 38, "resolving": 0})
            assert runner.feed.render_status_bar().plain.startswith(" # Hooks  38  │  Last Event ")
        finally:
            runner._stop_live_terminal()


class TestOnProgressWithoutTerminal:
    def test_logs_hooks_ready_once_resolving_is_done(self, tmp_path):
        runner = make_runner(tmp_path)
        try:
            runner.feed.log = MagicMock()

            runner._on_progress({"frooky": "progress", "hooked": 30, "resolving": 4, "notFound": 0})
            runner._on_progress({"frooky": "progress", "hooked": 38, "resolving": 0, "notFound": 1})
            runner._on_progress({"frooky": "progress", "hooked": 38, "resolving": 0, "notFound": 1})

            runner.feed.log.assert_called_once_with("info", "Hooks ready: 38 hooked, 1 not found")
        finally:
            runner._stop_live_terminal()


class TestOnSessionDetached:
    def test_sets_stop_reason_and_event(self, tmp_path):
        runner = make_runner(tmp_path)
        try:
            runner._on_session_detached("process-terminated", None)

            assert runner._end.stop_reason == "process-terminated"
            assert runner._stop_event.is_set()
        finally:
            runner._stop_live_terminal()

    def test_first_call_wins(self, tmp_path):
        runner = make_runner(tmp_path)
        try:
            runner._on_session_detached("device-lost", None)
            runner._on_session_detached("application-requested", None)

            assert runner._end.stop_reason == "device-lost"
        finally:
            runner._stop_live_terminal()


class TestDescribeStopReason:
    def test_no_reason_yet(self, tmp_path):
        runner = make_runner(tmp_path)
        try:
            assert runner._end.describe() == "stopped"
        finally:
            runner._stop_live_terminal()

    def test_user_interrupt(self, tmp_path):
        runner = make_runner(tmp_path)
        try:
            runner._end.stop_reason = "user interrupt"
            assert runner._end.describe() == "stopped by user (Ctrl+C)"
        finally:
            runner._stop_live_terminal()

    def test_frida_reason_is_humanized(self, tmp_path):
        runner = make_runner(tmp_path)
        try:
            runner._end.stop_reason = "process-terminated"
            assert runner._end.describe() == "Process terminated"
        finally:
            runner._stop_live_terminal()

    def test_error_message_is_kept_as_is(self, tmp_path):
        runner = make_runner(tmp_path)
        try:
            runner._end.stop_reason = "error: unable to find device with id emulator-5554"
            assert runner._end.describe() == "Error: unable to find device with id emulator-5554"
        finally:
            runner._stop_live_terminal()

    def test_crash_takes_priority_and_includes_summary(self, tmp_path):
        runner = make_runner(tmp_path)
        try:
            runner._end.stop_reason = "process-terminated"
            runner._end.crash = MagicMock(summary="native crash in libfoo.so")

            assert runner._end.describe() == "process crashed (native crash in libfoo.so)"
        finally:
            runner._stop_live_terminal()

    def test_agent_crash_report_explains_process_termination(self, tmp_path):
        runner = make_runner(tmp_path)
        try:
            runner._end.record_agent_crash({"type": "abort", "address": "libc.so!abort+0xc0"})
            runner._end.stop_reason = "process-terminated"

            assert runner._end.describe() == "process crashed (abort at libc.so!abort+0xc0)"
        finally:
            runner._stop_live_terminal()

    def test_agent_crash_report_is_ignored_when_the_process_survived(self, tmp_path):
        runner = make_runner(tmp_path)
        try:
            runner._end.record_agent_crash({"type": "abort", "address": "libc.so!abort+0xc0"})
            runner._end.stop_reason = "user interrupt"

            assert runner._end.describe() == "stopped by user (Ctrl+C)"
        finally:
            runner._stop_live_terminal()


class TestExitCodeForStopReason:
    def test_none_is_success(self, tmp_path):
        runner = make_runner(tmp_path)
        try:
            assert runner._end.exit_code == 0
        finally:
            runner._stop_live_terminal()

    def test_user_interrupt_is_success(self, tmp_path):
        runner = make_runner(tmp_path)
        try:
            runner._end.stop_reason = "user interrupt"
            assert runner._end.exit_code == 0
        finally:
            runner._stop_live_terminal()

    def test_lost_connection_is_failure(self, tmp_path):
        runner = make_runner(tmp_path)
        try:
            runner._end.stop_reason = "device-lost"
            assert runner._end.exit_code == 1
        finally:
            runner._stop_live_terminal()


class TestPrintSummary:
    def test_reports_event_count_and_output_path(self, tmp_path, capsys):
        runner = make_runner(tmp_path)
        try:
            runner._output_opened = True
            runner.output.event_count = 5
            runner._end.stop_reason = "process-terminated"

            runner._print_summary()

            out = capsys.readouterr().out
            assert "Stopped: Process terminated" in out
            assert "Events captured: 5" in out
            assert str(runner.options.output_path) in out
        finally:
            runner._stop_live_terminal()

    def test_reports_final_hook_counts_when_resolved(self, tmp_path, capsys):
        runner = make_runner(tmp_path)
        try:
            runner._output_opened = True
            runner._hook_status.update(42, 0, not_found=1, waiting=2)

            runner._print_summary()

            out = capsys.readouterr().out
            assert "  Hooks: 42 hooked, 2 waiting, 1 not found" in out
        finally:
            runner._stop_live_terminal()

    def test_reports_hooks_in_the_crashing_modules_when_no_hooked_function_crashed(self, tmp_path, capsys):
        runner = make_runner(tmp_path)
        try:
            runner.platform = "android"
            runner._end.record_agent_crash(
                {
                    "frooky": "crash",
                    "type": "abort",
                    "address": "0x7ea98d302b90 libc.so!abort+0xc0",
                    "backtrace": [{"frame": "0x7ea6c9c7cae5 libart.so!JniAbort+0xa55"}, {"frame": "0x7ea6c527c803 libfoo.so!Java_Foo_bar+0x42"}],
                    "hooks": ["libfoo.so+0x7a0"],
                }
            )
            runner._end.stop_reason = "process-terminated"

            runner._print_summary()

            out = capsys.readouterr().out
            assert "Stopped: process crashed (abort at 0x7ea98d302b90 libc.so!abort+0xc0)" in out
            assert "No hooked function on the crashing stack, but hooks in its modules: libfoo.so+0x7a0" in out
            assert "    0x7ea6c527c803 libfoo.so!Java_Foo_bar+0x42" in out
            assert "For the full crash report run: adb logcat -d -b crash" in out
            assert "ANR" not in out
        finally:
            runner._stop_live_terminal()

    def test_reports_the_hooked_function_the_app_crashed_in(self, tmp_path, capsys):
        runner = make_runner(tmp_path)
        try:
            runner._end.record_agent_crash(
                {
                    "frooky": "crash",
                    "type": "access-violation",
                    "address": "0x7ea6c52477b4 libfoo.so!receive_utf8+0x4",
                    "backtrace": [{"frame": "0x7ea6c52477b4 libfoo.so!receive_utf8+0x4", "hook": "libfoo.so+0x7b3"}],
                    "hooks": ["libfoo.so+0x7a0", "libfoo.so+0x7b3"],
                }
            )
            runner._end.stop_reason = "process-terminated"

            runner._print_summary()

            out = capsys.readouterr().out
            assert "Crashed in hooked function: libfoo.so+0x7b3" in out
            assert "→ 0x7ea6c52477b4 libfoo.so!receive_utf8+0x4  ← hook libfoo.so+0x7b3" in out
            assert "No hooked function" not in out
        finally:
            runner._stop_live_terminal()

    def test_hints_at_logcat_when_an_android_app_terminated_without_crash_report(self, tmp_path, capsys):
        runner = make_runner(tmp_path)
        try:
            runner.platform = "android"
            runner._end.stop_reason = "process-terminated"

            runner._print_summary()

            out = capsys.readouterr().out
            assert "Stopped: Process terminated" in out
            assert "If the app crashed, for the crash report run: adb logcat -d -b crash" in out
            assert "If the app stopped responding (ANR), run: adb logcat -d -b events | grep am_anr" in out
            assert "Backtrace" not in out
        finally:
            runner._stop_live_terminal()


class TestRunSessionLoss:
    def _make_wired_runner(self, monkeypatch, tmp_path, **option_overrides):
        hook_file = tmp_path / "hooks.yaml"
        hook_file.write_text("hookCollections: []\n")

        device = MagicMock()
        device.name = "Test Device"
        device.id = "test-device"
        session = MagicMock()
        session.create_script.return_value = MagicMock()

        monkeypatch.setattr("frooky.runner.runner.get_device", lambda options, choose: device)
        monkeypatch.setattr("frooky.runner.runner.detect_platform", lambda d, pid=None: "android")
        monkeypatch.setattr("frooky.runner.runner.attach_or_spawn", lambda d, o, log=None: (session, None))
        monkeypatch.setattr("frooky.runner.runner.get_device_frida_version", lambda s: "16.0.0")
        monkeypatch.setattr("frooky.runner.runner.load_user_scripts", lambda session, agent, paths, feed, platform, runtime: [])
        monkeypatch.setattr("frooky.runner.runner.load_hook_configs", lambda paths: [{"hookCollections": []} for _ in paths])

        defaults = {"hook_paths": [hook_file], "output_path": tmp_path / "out.json", "attach_pid": 1234}
        defaults.update(option_overrides)
        runner = FrookyRunner(RunnerOptions(**defaults))
        return runner, session

    def test_exits_gracefully_when_session_detaches(self, monkeypatch, tmp_path, capsys):
        runner, session = self._make_wired_runner(monkeypatch, tmp_path)

        def fake_sleep(seconds):
            runner._on_session_detached("process-terminated", None)

        monkeypatch.setattr("frooky.runner.runner.time.sleep", fake_sleep)

        exit_code = runner.run()

        session.on.assert_any_call("detached", runner._on_session_detached)
        assert exit_code == 1
        assert "Stopped: Process terminated" in capsys.readouterr().out

    def test_exits_cleanly_on_keyboard_interrupt(self, monkeypatch, tmp_path, capsys):
        runner, _session = self._make_wired_runner(monkeypatch, tmp_path)

        def fake_sleep(seconds):
            raise KeyboardInterrupt

        monkeypatch.setattr("frooky.runner.runner.time.sleep", fake_sleep)

        exit_code = runner.run()

        assert exit_code == 0
        assert "Stopped: stopped by user (Ctrl+C)" in capsys.readouterr().out

    def test_handles_sigint_when_started_with_sigint_ignored(self, monkeypatch, tmp_path, capsys):
        runner, _session = self._make_wired_runner(monkeypatch, tmp_path)
        previous = signal.signal(signal.SIGINT, signal.SIG_IGN)
        try:

            def send_sigint(seconds):
                signal.raise_signal(signal.SIGINT)

            monkeypatch.setattr("frooky.runner.runner.time.sleep", send_sigint)

            exit_code = runner.run()

            assert signal.getsignal(signal.SIGINT) == signal.SIG_IGN
        finally:
            signal.signal(signal.SIGINT, previous)

        assert exit_code == 0
        assert "Stopped: stopped by user (Ctrl+C)" in capsys.readouterr().out

    def test_prepares_the_agent_for_the_detach_before_unloading_it(self, monkeypatch, tmp_path):
        runner, session = self._make_wired_runner(monkeypatch, tmp_path)
        script = session.create_script.return_value
        calls = []
        script.exports_sync.prepare_detach.side_effect = lambda: calls.append("prepare_detach")
        script.unload.side_effect = lambda: calls.append("unload")
        session.detach.side_effect = lambda: calls.append("detach")

        def fake_sleep(seconds):
            raise KeyboardInterrupt

        monkeypatch.setattr("frooky.runner.runner.time.sleep", fake_sleep)

        runner.run()

        assert calls == ["prepare_detach", "unload", "detach"]

    def test_unloads_the_agent_when_preparing_the_detach_fails(self, monkeypatch, tmp_path):
        runner, session = self._make_wired_runner(monkeypatch, tmp_path)
        script = session.create_script.return_value
        script.exports_sync.prepare_detach.side_effect = RuntimeError("script is destroyed")

        def fake_sleep(seconds):
            raise KeyboardInterrupt

        monkeypatch.setattr("frooky.runner.runner.time.sleep", fake_sleep)

        runner.run()

        script.unload.assert_called_once()
        session.detach.assert_called_once()

    def test_waits_for_the_detach_when_interrupted_again(self, monkeypatch, tmp_path, capsys):
        runner, session = self._make_wired_runner(monkeypatch, tmp_path)
        waiting_again = threading.Event()
        calls = []

        def detach():
            waiting_again.wait(10)
            calls.append("detach")

        session.detach.side_effect = detach

        class InterruptedOnce(threading.Thread):
            def join(self, timeout=None):
                if self.name == "frooky-detach" and not waiting_again.is_set() and not calls:
                    if getattr(self, "interrupted", False):
                        waiting_again.set()
                    else:
                        self.interrupted = True
                        raise KeyboardInterrupt
                super().join(timeout)

        monkeypatch.setattr("frooky.runner.runner.threading.Thread", InterruptedOnce)

        def fake_sleep(seconds):
            raise KeyboardInterrupt

        monkeypatch.setattr("frooky.runner.runner.time.sleep", fake_sleep)

        exit_code = runner.run()

        out = capsys.readouterr().out
        assert exit_code == 0
        assert calls == ["detach"]
        assert "The agent didn't respond" not in out
        assert "Stopped: stopped by user (Ctrl+C)" in out

    def test_stops_when_the_agent_does_not_respond(self, monkeypatch, tmp_path, capsys):
        runner, session = self._make_wired_runner(monkeypatch, tmp_path)
        never_detached = threading.Event()
        session.detach.side_effect = lambda: never_detached.wait()
        monkeypatch.setattr("frooky.runner.runner.DETACH_TIMEOUT_SECONDS", 0.1)

        def fake_sleep(seconds):
            raise KeyboardInterrupt

        monkeypatch.setattr("frooky.runner.runner.time.sleep", fake_sleep)

        exit_code = runner.run()

        never_detached.set()
        out = capsys.readouterr().out
        assert exit_code == 0
        assert "The agent didn't respond within 0.1 s" in out
        assert "Stopped: stopped by user (Ctrl+C)" in out


class TestRunRuntime:
    def _run(self, monkeypatch, tmp_path, **option_overrides):
        runner, session = TestRunSessionLoss()._make_wired_runner(monkeypatch, tmp_path, **option_overrides)

        def fake_sleep(seconds):
            raise KeyboardInterrupt

        monkeypatch.setattr("frooky.runner.runner.time.sleep", fake_sleep)
        runner.run()
        return session

    def test_uses_fridas_default_runtime_without_override(self, monkeypatch, tmp_path, capsys):
        session = self._run(monkeypatch, tmp_path)

        assert session.create_script.call_args.kwargs == {"runtime": None}
        out = capsys.readouterr().out
        assert "Runtime:" in out and "QuickJS" in out
        assert "Hook files" not in out

    def test_uses_v8_runtime(self, monkeypatch, tmp_path, capsys):
        session = self._run(monkeypatch, tmp_path, runtime="v8")

        assert session.create_script.call_args.kwargs == {"runtime": "v8"}
        out = capsys.readouterr().out
        assert "Runtime:" in out and "V8" in out

    @pytest.mark.parametrize(("runtime", "simulator", "loads_the_agent"), [("v8", True, False), ("v8", False, True), (None, True, True)])
    def test_refuses_v8_only_in_the_ios_simulator(self, monkeypatch, tmp_path, capsys, runtime, simulator, loads_the_agent):
        runner, session = TestRunSessionLoss()._make_wired_runner(monkeypatch, tmp_path, runtime=runtime)
        monkeypatch.setattr("frooky.runner.runner.detect_platform", lambda d, pid=None: "ios")
        monkeypatch.setattr("frooky.runner.runner.runs_in_simulator", lambda s: simulator)
        monkeypatch.setattr("frooky.runner.runner.time.sleep", MagicMock(side_effect=KeyboardInterrupt))

        assert runner.run() == (0 if loads_the_agent else 1)
        assert session.create_script.called == loads_the_agent
        assert ("V8 doesn't work in the iOS Simulator" in " ".join(capsys.readouterr().out.split())) != loads_the_agent


class TestRunWatch:
    def _make_wired_runner(self, monkeypatch, tmp_path, watch, keep_empty_fields=False):
        hook_file = tmp_path / "hooks.yaml"
        hook_file.write_text("hookCollections: []\n")

        device = MagicMock()
        device.name = "Test Device"
        device.id = "test-device"
        session = MagicMock()
        script = MagicMock()
        session.create_script.return_value = script

        monkeypatch.setattr("frooky.runner.runner.get_device", lambda options, choose: device)
        monkeypatch.setattr("frooky.runner.runner.detect_platform", lambda d, pid=None: "android")
        monkeypatch.setattr("frooky.runner.runner.attach_or_spawn", lambda d, o, log=None: (session, None))
        monkeypatch.setattr("frooky.runner.runner.get_device_frida_version", lambda s: "16.0.0")
        monkeypatch.setattr("frooky.runner.runner.load_user_scripts", lambda session, agent, paths, feed, platform, runtime: [])

        runner = FrookyRunner(
            RunnerOptions(
                hook_paths=[hook_file],
                output_path=tmp_path / "out.json",
                attach_pid=1234,
                watch=watch,
                keep_empty_fields=keep_empty_fields,
            )
        )
        return runner, script, hook_file

    def _run_editing(self, monkeypatch, runner, edits):
        pending = list(edits)

        def fake_sleep(seconds):
            if not pending:
                raise KeyboardInterrupt
            pending.pop(0)()

        monkeypatch.setattr("frooky.runner.runner.time.sleep", fake_sleep)
        return runner.run()

    def test_loads_configs_with_their_file_paths_as_ids(self, monkeypatch, tmp_path):
        runner, script, hook_file = self._make_wired_runner(monkeypatch, tmp_path, watch=False)

        self._run_editing(monkeypatch, runner, [])

        script.exports_sync.init_frooky_agent.assert_called_once_with("warn", False, False, False)
        script.exports_sync.load_frooky_configs.assert_called_once_with([{"hookCollections": []}], [str(hook_file)])

    def test_passes_keep_empty_fields_to_agent(self, monkeypatch, tmp_path):
        runner, script, _ = self._make_wired_runner(monkeypatch, tmp_path, watch=False, keep_empty_fields=True)

        self._run_editing(monkeypatch, runner, [])

        script.exports_sync.init_frooky_agent.assert_called_once_with("warn", True, False, False)

    def test_passes_frida_types_to_agent(self, monkeypatch, tmp_path):
        runner, script, _ = self._make_wired_runner(monkeypatch, tmp_path, watch=False)
        runner.options.frida_types = True

        self._run_editing(monkeypatch, runner, [])

        script.exports_sync.init_frooky_agent.assert_called_once_with("warn", False, False, True)

    def test_sends_changed_hook_file_to_agent(self, monkeypatch, tmp_path, capsys):
        runner, script, hook_file = self._make_wired_runner(monkeypatch, tmp_path, watch=True)
        new_content = "hookCollections:\n  - module: libc.so\n    hooks: [open]\n"

        exit_code = self._run_editing(monkeypatch, runner, [lambda: _rewrite(hook_file, new_content)])

        assert exit_code == 0
        assert "Change detected in hooks.yaml, updating hooks..." in capsys.readouterr().out
        script.exports_sync.update_frooky_config.assert_called_once_with(str(hook_file), {"hookCollections": [{"module": "libc.so", "hooks": ["open"]}]})

    def test_r_reloads_every_hook_file_and_retries_failed_hooks(self, monkeypatch, tmp_path, capsys):
        runner, script, hook_file = self._make_wired_runner(monkeypatch, tmp_path, watch=True)

        self._run_editing(monkeypatch, runner, [lambda: runner._on_key("r")])

        script.exports_sync.update_frooky_config.assert_called_once_with(str(hook_file), {"hookCollections": []}, True)
        assert "Reloading hook files and retrying hooks that were not found..." in capsys.readouterr().out

    def test_r_picks_up_file_changes_without_watch(self, monkeypatch, tmp_path):
        runner, script, hook_file = self._make_wired_runner(monkeypatch, tmp_path, watch=False)
        new_content = "hookCollections:\n  - module: libc.so\n    hooks: [open]\n"

        def edit_and_press_r():
            _rewrite(hook_file, new_content)
            runner._on_key("R")

        self._run_editing(monkeypatch, runner, [edit_and_press_r])

        script.exports_sync.update_frooky_config.assert_called_once_with(str(hook_file), {"hookCollections": [{"module": "libc.so", "hooks": ["open"]}]}, True)

    def test_r_keeps_previous_version_when_hook_file_is_broken(self, monkeypatch, tmp_path, capsys):
        runner, script, hook_file = self._make_wired_runner(monkeypatch, tmp_path, watch=False)

        def break_and_press_r():
            _rewrite(hook_file, "hookCollections: [\n")
            runner._on_key("r")

        self._run_editing(monkeypatch, runner, [break_and_press_r])

        script.exports_sync.update_frooky_config.assert_not_called()
        assert "Not reloaded hooks.yaml, keeping the previous version" in capsys.readouterr().out

    def test_fails_before_connecting_to_device_when_hook_file_is_invalid(self, monkeypatch, tmp_path, capsys):
        hook_file = tmp_path / "hooks.yaml"
        hook_file.write_text("unknownKey: 1\nhookCollections: []\n")
        get_device_mock = MagicMock()
        monkeypatch.setattr("frooky.runner.runner.get_device", get_device_mock)
        runner = FrookyRunner(RunnerOptions(hook_paths=[hook_file], output_path=tmp_path / "out.json", attach_pid=1234))

        exit_code = runner.run()

        assert exit_code == 1
        get_device_mock.assert_not_called()
        out = capsys.readouterr().out
        assert "Invalid hook file hooks.yaml" in out
        assert "unknownKey" in out
        assert "Output written to" not in out

    def test_s_prints_the_hook_statistics(self, monkeypatch, tmp_path, capsys):
        monkeypatch.setenv("COLUMNS", "120")
        runner, script, _hook_file = self._make_wired_runner(monkeypatch, tmp_path, watch=False)
        script.exports_sync.hook_statistics.return_value = [{"config": "hooks.yaml", "target": "libc.so!open", "state": "installed", "waitsFor": "Module 'libc.so'", "overloads": None, "events": 7, "filtered": 3, "decodeMs": 12}]

        self._run_editing(monkeypatch, runner, [lambda: runner._on_key("s")])

        script.exports_sync.hook_statistics.assert_called_once_with()
        out = capsys.readouterr().out
        assert "Hook statistics" in out
        assert re.search(r"hooked\s+-\s+7\s+3\s+12 ms\s+libc\.so!open\s+hooks\.yaml", out)

    def test_e_toggles_printing_events(self, monkeypatch, tmp_path, capsys):
        runner, _script, _hook_file = self._make_wired_runner(monkeypatch, tmp_path, watch=False)

        self._run_editing(monkeypatch, runner, [lambda: runner._on_key("e")])
        assert runner._print_events is True
        assert "Printing events enabled" in capsys.readouterr().out

        runner._on_key("E")
        assert runner._print_events is False

    def test_ignores_other_keys(self, monkeypatch, tmp_path):
        runner, script, _hook_file = self._make_wired_runner(monkeypatch, tmp_path, watch=True)

        self._run_editing(monkeypatch, runner, [lambda: runner._on_key("x")])

        script.exports_sync.update_frooky_config.assert_not_called()

    def test_does_not_watch_without_flag(self, monkeypatch, tmp_path):
        runner, script, hook_file = self._make_wired_runner(monkeypatch, tmp_path, watch=False)

        self._run_editing(monkeypatch, runner, [lambda: _rewrite(hook_file, "hookCollections: [{module: x, hooks: [y]}]\n")])

        script.exports_sync.update_frooky_config.assert_not_called()

    def test_opens_and_closes_output_writer_during_run(self, monkeypatch, tmp_path):
        runner, _script, _hook_file = self._make_wired_runner(monkeypatch, tmp_path, watch=False)
        was_open = []

        def check_open(seconds):
            was_open.append(runner.output._file is not None)
            raise KeyboardInterrupt

        monkeypatch.setattr("frooky.runner.runner.time.sleep", check_open)
        runner.run()

        assert was_open == [True]
        assert runner.output._file is None


class TestRunSessionLostDuringAgentCall:
    def _crash_of_hooked_function(self, runner):
        runner._end.record_agent_crash(
            {
                "frooky": "crash",
                "type": "access-violation",
                "address": "0x7ea6c52477b4 libfoo.so!receive_utf8+0x4",
                "backtrace": [{"frame": "0x7ea6c52477b4 libfoo.so!receive_utf8+0x4", "hook": "libfoo.so+0x7b3"}],
            }
        )

    def test_does_not_call_the_agent_after_the_session_was_lost_while_sleeping(self, monkeypatch, tmp_path):
        runner, script, hook_file = TestRunWatch()._make_wired_runner(monkeypatch, tmp_path, watch=True)

        def lose_session_with_pending_work():
            _rewrite(hook_file, "hookCollections:\n  - module: libc.so\n    hooks: [open]\n")
            runner._on_key("s")
            runner._on_session_detached("process-terminated", None)

        TestRunWatch()._run_editing(monkeypatch, runner, [lose_session_with_pending_work])

        script.exports_sync.update_frooky_config.assert_not_called()
        script.exports_sync.hook_statistics.assert_not_called()

    def test_watcher_update_keeps_the_crash_when_the_session_is_lost_during_the_call(self, monkeypatch, tmp_path, capsys):
        monkeypatch.setenv("COLUMNS", "200")
        runner, script, hook_file = TestRunWatch()._make_wired_runner(monkeypatch, tmp_path, watch=True)

        def crash_during_update(*args):
            self._crash_of_hooked_function(runner)
            runner._on_session_detached("process-terminated", None)
            raise frida.InvalidOperationError("script has been destroyed")

        script.exports_sync.update_frooky_config.side_effect = crash_during_update

        exit_code = TestRunWatch()._run_editing(monkeypatch, runner, [lambda: _rewrite(hook_file, "hookCollections:\n  - module: libc.so\n    hooks: [open]\n")])

        assert exit_code == 1
        assert runner._end.stop_reason == "process-terminated"
        out = capsys.readouterr().out
        assert "Failed to update the hooks of hooks.yaml: script has been destroyed" in out
        assert "Stopped: process crashed (access-violation at 0x7ea6c52477b4 libfoo.so!receive_utf8+0x4)" in out
        assert "Crashed in hooked function: libfoo.so+0x7b3" in out

    def test_reload_keeps_the_crash_when_the_session_is_lost_after_the_call_failed(self, monkeypatch, tmp_path, capsys):
        runner, script, _hook_file = TestRunWatch()._make_wired_runner(monkeypatch, tmp_path, watch=False)
        script.exports_sync.update_frooky_config.side_effect = frida.InvalidOperationError("script has been destroyed")

        def report_crash():
            self._crash_of_hooked_function(runner)
            runner._on_session_detached("process-terminated", None)

        exit_code = TestRunWatch()._run_editing(monkeypatch, runner, [lambda: runner._on_key("r"), report_crash])

        assert exit_code == 1
        assert runner._end.stop_reason == "process-terminated"
        assert "Crashed in hooked function: libfoo.so+0x7b3" in capsys.readouterr().out

    def test_keeps_the_stop_reason_when_the_session_is_lost_during_setup(self, monkeypatch, tmp_path, capsys):
        runner, script, _hook_file = TestRunWatch()._make_wired_runner(monkeypatch, tmp_path, watch=False)

        def lose_session(*args):
            runner._on_session_detached("process-terminated", None)
            raise frida.InvalidOperationError("script has been destroyed")

        script.exports_sync.load_frooky_configs.side_effect = lose_session

        exit_code = runner.run()

        assert exit_code == 1
        assert "Stopped: Process terminated" in capsys.readouterr().out


class TestRunSpawn:
    def _make_wired_runner(self, monkeypatch, tmp_path):
        runner, script, _hook_file = TestRunWatch()._make_wired_runner(monkeypatch, tmp_path, watch=False)
        runner.options.attach_pid = None
        runner.options.spawn = "org.example.app"
        session = MagicMock()
        session.create_script.return_value = script
        device = MagicMock()
        device.name = "Test Device"
        device.id = "test-device"
        monkeypatch.setattr("frooky.runner.runner.get_device", lambda options, choose: device)
        monkeypatch.setattr("frooky.runner.runner.attach_or_spawn", lambda d, o, log=None: (session, 4321))
        return runner, script, device

    def test_kills_the_spawned_process_when_setup_fails(self, monkeypatch, tmp_path, capsys):
        runner, script, device = self._make_wired_runner(monkeypatch, tmp_path)
        script.load.side_effect = frida.TransportError("connection closed")

        exit_code = runner.run()

        assert exit_code == 1
        device.resume.assert_not_called()
        device.kill.assert_called_once_with(4321)
        out = capsys.readouterr().out
        assert "Killed the spawned process 4321, which was never resumed" in out
        assert "Error: connection closed" in out

    def test_kills_the_spawned_process_when_interrupted_before_resuming(self, monkeypatch, tmp_path):
        runner, script, device = self._make_wired_runner(monkeypatch, tmp_path)
        script.exports_sync.load_frooky_configs.side_effect = KeyboardInterrupt

        exit_code = runner.run()

        assert exit_code == 0
        device.kill.assert_called_once_with(4321)

    def test_leaves_the_resumed_process_running(self, monkeypatch, tmp_path):
        runner, _script, device = self._make_wired_runner(monkeypatch, tmp_path)

        TestRunWatch()._run_editing(monkeypatch, runner, [])

        device.resume.assert_called_once_with(4321)
        device.kill.assert_not_called()

    def test_reports_a_failed_kill(self, monkeypatch, tmp_path, capsys):
        monkeypatch.setenv("COLUMNS", "200")
        runner, script, device = self._make_wired_runner(monkeypatch, tmp_path)
        script.load.side_effect = frida.TransportError("connection closed")
        device.kill.side_effect = frida.ProcessNotFoundError("unable to find process with pid 4321")

        runner.run()

        assert "Failed to kill the suspended process 4321: unable to find process with pid 4321" in capsys.readouterr().out

    def test_logs_simulator_launch_and_attach_when_not_spawned_suspended(self, monkeypatch, tmp_path, capsys):
        monkeypatch.setenv("COLUMNS", "200")
        runner, script, device = self._make_wired_runner(monkeypatch, tmp_path)
        session = MagicMock()
        session.create_script.return_value = script
        monkeypatch.setattr("frooky.runner.runner.attach_or_spawn", lambda d, o, log=None: (session, None))
        monkeypatch.setattr("frooky.runner.runner.detect_platform", lambda d, pid=None: "ios")

        TestRunWatch()._run_editing(monkeypatch, runner, [])

        device.resume.assert_not_called()
        out = capsys.readouterr().out
        assert "org.example.app (launched, attached)" in out
        assert "Launched org.example.app in the iOS Simulator via simctl and attached" in out


class TestSessionRecords:
    def _make_wired_runner(self, monkeypatch, tmp_path, hook_files: dict[str, str], **options):
        paths = []
        for name, content in hook_files.items():
            path = tmp_path / name
            path.write_text(content)
            paths.append(path)

        device = MagicMock()
        device.name = "Test Device"
        device.query_system_parameters.return_value = {"os": {"id": "android", "version": "15"}, "arch": "arm64"}
        device.enumerate_applications.return_value = []
        session = MagicMock()
        script = MagicMock()
        script.exports_sync.hook_summary.return_value = None
        session.create_script.return_value = script

        monkeypatch.setattr("frooky.runner.runner.get_device", lambda options, choose: device)
        monkeypatch.setattr("frooky.runner.runner.detect_platform", lambda d, pid=None: "android")
        monkeypatch.setattr("frooky.runner.runner.attach_or_spawn", lambda d, o, log=None: (session, None))
        monkeypatch.setattr("frooky.runner.runner.get_device_frida_version", lambda s: "17.0.0")
        monkeypatch.setattr("frooky.runner.runner.load_user_scripts", lambda session, agent, paths, feed, platform, runtime: [])

        defaults = {"hook_paths": paths, "hook_file_names": {path: f"rules/{path.name}" for path in paths}, "output_path": tmp_path / "out.ndjson", "attach_pid": 1234}
        runner = FrookyRunner(RunnerOptions(**{**defaults, **options}))
        return runner, script, paths

    def _run(self, monkeypatch, runner, steps=()):
        pending = list(steps)

        def fake_sleep(seconds):
            if not pending:
                raise KeyboardInterrupt
            pending.pop(0)()

        monkeypatch.setattr("frooky.runner.runner.time.sleep", fake_sleep)
        exit_code = runner.run()
        output = runner.options.output_path
        return exit_code, [json.loads(line) for line in output.read_text(encoding="utf-8").splitlines()] if output.exists() else []

    def test_the_output_starts_with_the_session_and_ends_with_how_it_ended(self, monkeypatch, tmp_path):
        ecb = "metadata: { id: crypto-ecb-mode, severity: high, custom: { cwe: 327 } }\nhookCollections: []\n"
        runner, script, _ = self._make_wired_runner(monkeypatch, tmp_path, {"ecb.yaml": ecb, "plain.yaml": "hookCollections: []\n"})
        call = '{"id":"1","timestamp":"t","type":"call","kind":"native","hookFiles":["rules/plain.yaml"],"module":"libc.so","symbol":"open"}'
        rows = [{"hookFile": "rules/plain.yaml", "kind": "native", "module": "libc.so", "symbol": "open", "state": "hooked", "recorded": 1, "filtered": 0}]
        script.exports_sync.hook_summary.return_value = rows

        exit_code, records = self._run(monkeypatch, runner, [lambda: runner.output.append(call)])

        assert exit_code == 0
        assert [record["type"] for record in records] == ["session-start", "call", "session-end"]
        start, _, end = records
        assert start["device"] == {"name": "Test Device", "platform": "Android", "os": "15", "arch": "arm64"}
        assert start["target"] == {"pid": 1234, "spawned": False}
        assert start["frida"]["device"] == "17.0.0"
        assert [(hook_file["id"], hook_file["path"], hook_file.get("metadata")) for hook_file in start["hookFiles"]] == [
            ("crypto-ecb-mode", "rules/ecb.yaml", {"id": "crypto-ecb-mode", "severity": "high", "custom": {"cwe": 327}}),
            ("rules/plain.yaml", "rules/plain.yaml", None),
        ]
        assert (end["reason"], end["hooks"]) == ("user-interrupt", rows)
        assert end["duration"] >= 0

    def test_names_each_hook_file_to_the_agent_as_given_on_the_command_line(self, monkeypatch, tmp_path):
        runner, script, _ = self._make_wired_runner(monkeypatch, tmp_path, {"a.yaml": "hookCollections: []\n"})

        self._run(monkeypatch, runner, [lambda: runner._on_key("r")])

        script.exports_sync.load_frooky_configs.assert_called_once_with([{"hookCollections": []}], ["rules/a.yaml"])
        script.exports_sync.update_frooky_config.assert_called_once_with("rules/a.yaml", {"hookCollections": []}, True)

    def test_reads_the_hook_summary_before_the_agent_removes_its_hooks(self, monkeypatch, tmp_path):
        runner, script, _ = self._make_wired_runner(monkeypatch, tmp_path, {"a.yaml": "hookCollections: []\n"})
        calls = []
        script.exports_sync.hook_summary.side_effect = lambda: calls.append("hook_summary")
        script.exports_sync.prepare_detach.side_effect = lambda: calls.append("prepare_detach")

        self._run(monkeypatch, runner)

        assert calls == ["hook_summary", "prepare_detach"]

    def test_a_session_that_the_app_ended_has_no_hooks_in_its_last_record(self, monkeypatch, tmp_path):
        runner, script, _ = self._make_wired_runner(monkeypatch, tmp_path, {"a.yaml": "hookCollections: []\n"})

        exit_code, records = self._run(monkeypatch, runner, [lambda: runner._on_session_detached("process-terminated", None)])

        assert exit_code == 1
        script.exports_sync.hook_summary.assert_not_called()
        assert records[-1]["type"] == "session-end"
        assert records[-1]["reason"] == "process-terminated"
        assert "hooks" not in records[-1]

    def test_a_run_that_reaches_no_device_still_has_both_records(self, monkeypatch, tmp_path):
        runner, _, _ = self._make_wired_runner(monkeypatch, tmp_path, {"a.yaml": "hookCollections: []\n"})
        monkeypatch.setattr("frooky.runner.runner.get_device", MagicMock(side_effect=RuntimeError("no device")))

        exit_code, records = self._run(monkeypatch, runner)

        assert exit_code == 1
        assert [record["type"] for record in records] == ["session-start", "session-end"]
        assert "device" not in records[0]
        assert (records[1]["reason"], records[1]["message"]) == ("error", "no device")
        assert "duration" not in records[1]

    def test_minimal_output_has_only_the_calls(self, monkeypatch, tmp_path):
        runner, _, _ = self._make_wired_runner(monkeypatch, tmp_path, {"a.yaml": "hookCollections: []\n"}, minimal=True)
        call = '{"id":"1","timestamp":"t","type":"call","kind":"native","hookFiles":["rules/a.yaml"],"module":"libc.so","symbol":"open"}'
        hook = '{"id":"2","timestamp":"t","type":"hook","state":"hooked","hookFile":"rules/a.yaml","kind":"native","module":"libc.so","symbol":"open"}'

        _, records = self._run(monkeypatch, runner, [lambda: runner.output.append(f"{hook}\n{call}")])

        assert records == [{"module": "libc.so", "symbol": "open"}]

    def test_rejects_two_hook_files_with_the_same_id_before_connecting(self, monkeypatch, tmp_path, capsys):
        same = "metadata: { id: crypto }\nhookCollections: []\n"
        runner, _, _ = self._make_wired_runner(monkeypatch, tmp_path, {"a.yaml": same, "b.yaml": same})
        get_device = MagicMock()
        monkeypatch.setattr("frooky.runner.runner.get_device", get_device)

        exit_code, records = self._run(monkeypatch, runner)

        assert exit_code == 1
        assert not runner.options.output_path.exists()
        assert records == []
        get_device.assert_not_called()
        assert "The hook files rules/a.yaml and rules/b.yaml have the same id 'crypto'" in " ".join(capsys.readouterr().out.split())

    def test_the_same_hook_file_given_twice_is_no_conflict(self, monkeypatch, tmp_path):
        runner, _, paths = self._make_wired_runner(monkeypatch, tmp_path, {"a.yaml": "metadata: { id: crypto }\nhookCollections: []\n"})
        runner.options.hook_paths = [paths[0], paths[0]]

        exit_code, records = self._run(monkeypatch, runner)

        assert exit_code == 0
        assert [hook_file["id"] for hook_file in records[0]["hookFiles"]] == ["crypto"]

    def test_does_not_reload_a_hook_file_that_takes_the_id_of_another(self, monkeypatch, tmp_path, capsys):
        files = {"a.yaml": "metadata: { id: first }\nhookCollections: []\n", "b.yaml": "metadata: { id: second }\nhookCollections: []\n"}
        runner, script, paths = self._make_wired_runner(monkeypatch, tmp_path, files, watch=True)

        self._run(monkeypatch, runner, [lambda: _rewrite(paths[1], "metadata: { id: first }\nhookCollections: []\n")])

        script.exports_sync.update_frooky_config.assert_not_called()
        assert "Not reloaded b.yaml, keeping the previous version: The hook files rules/a.yaml and rules/b.yaml have the same id 'first'" in " ".join(capsys.readouterr().out.split())


def _rewrite(path, content):
    # Bump mtime because a same-tick rewrite might otherwise keep the same timestamp.
    path.write_text(content)
    st = path.stat()
    os.utime(path, ns=(st.st_atime_ns, st.st_mtime_ns + 1_000_000_000))


class TestCrashFromTheApp:
    def test_summary_escapes_control_characters(self, tmp_path, capsys):
        runner = make_runner(tmp_path)
        try:
            runner.platform = "android"
            evil = "\x1b]52;c;ZXZpbA==\x07"
            runner._end.record_agent_crash({"type": f"abort{evil}", "address": "0x1", "backtrace": [{"frame": f"0x1 lib{evil}.so!f+0x1", "hook": f"h{evil}"}], "hooks": [evil]})
            runner._end.stop_reason = "process-terminated"

            runner._print_summary()

            out = capsys.readouterr().out
            assert "\x1b]52" not in out
            assert "\\x1b]52" in out
        finally:
            runner._stop_live_terminal()

    def test_malformed_report_does_not_break_the_summary(self, tmp_path, capsys):
        runner = make_runner(tmp_path)
        try:
            runner.platform = "android"
            runner._end.record_agent_crash({"type": "abort", "backtrace": ["no frame", 3], "hooks": "no list"})
            runner._end.stop_reason = "process-terminated"

            runner._print_summary()

            assert "process crashed (abort" in capsys.readouterr().out
        finally:
            runner._stop_live_terminal()

    def test_malformed_progress_is_ignored(self, tmp_path):
        runner = make_runner(tmp_path)
        try:
            runner._on_progress({"hooked": "many"})
        finally:
            runner._stop_live_terminal()

    def test_malformed_statistics_are_logged(self, tmp_path):
        runner = make_runner(tmp_path)
        try:
            runner.script = MagicMock()
            runner.script.exports_sync.hook_statistics.return_value = [{"no": "state"}]
            runner.feed.log = MagicMock()

            runner._print_hook_statistics()

            assert "Failed to print the hook statistics" in runner.feed.log.call_args.args[1]
        finally:
            runner._stop_live_terminal()


class TestReportDetachment:
    def _run(self, monkeypatch, tmp_path, crash=None, lose_session=None, **options):
        monkeypatch.setenv("COLUMNS", "200")
        runner, session = TestRunSessionLoss()._make_wired_runner(monkeypatch, tmp_path, **options)

        def fake_sleep(seconds):
            if lose_session:
                lose_session(runner)
            session.create_script.return_value.exports_sync.prepare_detach.side_effect = frida.InvalidOperationError("script has been destroyed")
            runner._on_session_detached("process-terminated", crash)

        monkeypatch.setattr("frooky.runner.runner.time.sleep", fake_sleep)
        assert runner.run() == 1

    def test_default_output_has_no_new_lines(self, monkeypatch, tmp_path, capsys):
        self._run(monkeypatch, tmp_path)

        out = capsys.readouterr().out
        assert "INFO" not in out
        assert "DEBUG" not in out

    def test_info_lines_come_before_the_summary(self, monkeypatch, tmp_path, capsys):
        self._run(monkeypatch, tmp_path, lose_session=lambda runner: runner._on_progress({"hooked": 1}), agent_option_verbose=True)

        out = capsys.readouterr().out
        assert re.search(r"Session detached: process-terminated \(pid 1234\), \d+\.\d s after attach, \d+\.\d s after hooks ready\n", out)
        assert "No crash reported by Frida or the agent" in out
        assert out.index("Session detached") < out.index("No crash reported") < out.index("Stopped: Process terminated")
        assert "DEBUG" not in out

    def test_debug_lines_show_the_crash_and_the_last_agent_activity(self, monkeypatch, tmp_path, capsys):
        crash = MagicMock(summary="SIGSEGV\x1b]52", report="line 1\nline 2\x07", parameters={}, pid=1234, process_name="app")

        self._run(monkeypatch, tmp_path, crash=crash, lose_session=lambda runner: runner._end.record_agent_message("events"), agent_option_very_verbose=True)

        out = capsys.readouterr().out
        assert "before the hooks were ready" in out
        assert "Crash reported by Frida: SIGSEGV\\x1b]52" in out
        assert "line 2\\x07" in out
        assert re.search(r"Last message from the agent: events at \d\d:\d\d:\d\d\.\d{3}, 0\.0 s before the session detached", out)
        assert "RPC call failed because the session was gone: prepare_detach(): script has been destroyed" in out

    def test_shows_the_crash_report_of_the_agent(self, monkeypatch, tmp_path, capsys):
        self._run(
            monkeypatch,
            tmp_path,
            lose_session=lambda runner: runner._end.record_agent_crash({"type": "abort", "address": "libc.so!abort+0xc0", "hooks": ["libfoo.so+0x7a0"]}),
            agent_option_very_verbose=True,
        )

        out = capsys.readouterr().out
        assert "Crash reported by the agent: abort at libc.so!abort+0xc0" in out
        assert '"libfoo.so+0x7a0"' in out
        assert "No crash reported" not in out

    def test_silent_when_the_user_stopped(self, tmp_path, capsys):
        runner = make_runner(tmp_path, agent_option_very_verbose=True)
        runner._end.stop_reason = "user interrupt"
        runner._on_session_detached("application-requested", None)

        runner._report_detachment()

        assert runner._end.detachment is None
        assert capsys.readouterr().out == ""

    def test_error_thrown_by_the_agent_is_no_lost_session(self, tmp_path):
        runner = make_runner(tmp_path)
        runner.script = MagicMock()
        runner.script.exports_sync.hook_statistics.side_effect = frida.RPCException("Error: x")

        runner._print_hook_statistics()

        assert runner._end.failed_rpc_calls == []


class TestSelfTermination:
    def test_confirms_the_receipt_and_logs_the_escaped_stack(self, monkeypatch, tmp_path, capsys):
        monkeypatch.setenv("COLUMNS", "200")
        runner = make_runner(tmp_path, agent_option_verbose=True)
        runner.script = MagicMock()

        runner._on_self_termination({"call": "kill(1234, SIGKILL)", "javaStackTrace": ["a.B.c\x1b]52 (B.kt:1)"], "nativeStackTrace": [], "skipped": "before-ready"})

        runner.script.post.assert_called_once_with({"type": "selfTerminationReceived"})
        out = capsys.readouterr().out
        assert "The app tries to end itself: kill(1234, SIGKILL)" in out
        assert "a.B.c\\x1b]52 (B.kt:1)" in out
        assert "Native stack trace" not in out
        assert "Stack trace incomplete: before-ready" in out

    def test_malformed_report_is_still_confirmed(self, tmp_path):
        runner = make_runner(tmp_path, agent_option_verbose=True)
        runner.script = MagicMock()

        runner._on_self_termination({"javaStackTrace": "no list"})

        runner.script.post.assert_called_once()

    def test_the_agent_watches_only_with_v(self, monkeypatch, tmp_path):
        runner, script, _hook_file = TestRunWatch()._make_wired_runner(monkeypatch, tmp_path, watch=False)
        runner.options.agent_option_verbose = True

        TestRunWatch()._run_editing(monkeypatch, runner, [])

        script.exports_sync.init_frooky_agent.assert_called_once_with("info", False, True, False)
