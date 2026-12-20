from __future__ import annotations

import json
import signal
import threading
import time
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime
from importlib.resources import files
from pathlib import Path
from typing import Optional

import frida
from rich.text import Text

from .. import __version__ as frooky_version
from ..palette import LEVEL_STYLES
from ..sanitize import escape_controls, escape_strings
from .config import load_hook_config, load_hook_configs, load_user_scripts
from .device import (
    attach_or_spawn,
    choose_device,
    describe_target,
    detect_platform,
    get_device,
    get_device_frida_version,
    session_pid,
)
from .feed import Feed, HookStatus
from .keys import KeyListener
from .messages import create_log_handler, create_message_handler
from .options import RunnerOptions
from .output import OutputWriter
from .watcher import HookFileWatcher, describe_reload_error

# How long unloading the scripts and detaching may take. Both need the agent, which never responds again when the app
# deadlocks inside a hook. Under heavy load, a normal stop takes up to ~8 s, plus 1 to 3 s for prepareDetach().
DETACH_TIMEOUT_SECONDS = 13.0


@contextmanager
def _default_sigint_handler():
    # Non-interactive service runners may start processes with SIGINT ignored, preventing graceful Ctrl+C stops.
    if threading.current_thread() is not threading.main_thread() or signal.getsignal(signal.SIGINT) != signal.SIG_IGN:
        yield
        return
    signal.signal(signal.SIGINT, signal.default_int_handler)
    try:
        yield
    finally:
        signal.signal(signal.SIGINT, signal.SIG_IGN)


@dataclass(frozen=True)
class _Detachment:
    reason: str
    crash: Optional[frida.Crash]
    at: float


@dataclass(frozen=True)
class _AgentMessage:
    type: str
    at: float
    clock: datetime


class FrookyRunner:
    def __init__(self, options: RunnerOptions):
        self.options = options
        self.session: Optional[frida.Session] = None
        self.script: Optional[frida.Script] = None
        self.user_scripts: list[frida.Script] = []
        self.device: Optional[frida.Device] = None
        self.platform: Optional[str] = None
        self.spawned_pid: Optional[int] = None
        self._spawned_resumed = False
        self.device_frida_version: Optional[str] = None
        self.output = OutputWriter(
            options.output_path,
            minimal=options.minimal,
            output_format=options.output_format,
            warn=lambda text: self.feed.log("warn", text),
        )
        # Set once the output file is truncated so a run that fails earlier reports no output.
        self._output_opened = False
        self.feed = Feed()
        self._hook_status = HookStatus()
        self._stop_event = threading.Event()
        self._stop_reason: Optional[str] = None
        self._crash = None
        # Agent report of a native exception; Frida's crash object is empty on Android.
        self._agent_crash: Optional[dict] = None
        self._detachment: Optional[_Detachment] = None
        self._pid: Optional[int] = None
        # time.monotonic() values.
        self._attached_at: Optional[float] = None
        self._hooks_ready_at: Optional[float] = None
        self._last_agent_message: Optional[_AgentMessage] = None
        self._failed_rpc_calls: list[str] = []
        self._reload_requested = threading.Event()
        self._statistics_requested = threading.Event()
        self._print_events = options.print_events
        self._key_listener = KeyListener(self._on_key)

    def _choose_device(self, devices: list[frida.Device]) -> frida.Device:
        with self.feed.paused():
            return choose_device(devices)

    def _stop_live_terminal(self):
        self.feed.stop()

    def _on_session_detached(self, reason: str, crash) -> None:
        # "application-requested" is frooky's own detach.
        if self._detachment is None and reason != "application-requested":
            self._detachment = _Detachment(reason, crash, time.monotonic())
        if self._stop_reason is not None:
            return
        self._stop_reason = reason
        self._crash = crash
        self._stop_event.set()

    def _on_agent_message(self, message_type: str) -> None:
        self._last_agent_message = _AgentMessage(message_type, time.monotonic(), datetime.now())

    def _call_agent(self, name: str, *args):
        try:
            return getattr(self.script.exports_sync, name)(*args)
        except Exception as e:
            # An RPCException comes from the agent itself, so the session still exists.
            if not isinstance(e, frida.RPCException):
                self._failed_rpc_calls.append(f"{name}(): {e}")
            raise

    def _on_key(self, key: str) -> None:
        if key in ("r", "R"):
            self._reload_requested.set()
        elif key in ("s", "S"):
            self._statistics_requested.set()
        elif key in ("e", "E"):
            self._print_events = not self._print_events
            self.feed.log("info", f"Printing events {'enabled' if self._print_events else 'disabled'}")

    def _print_hook_statistics(self) -> None:
        try:
            statistics = self._call_agent("hook_statistics")
        except Exception as e:
            self.feed.log("error", f"Failed to read the hook statistics: {e}")
            return
        try:
            self.feed.hook_statistics(statistics)
        except Exception as e:
            # Guard against malformed payloads from the agent running inside the target app.
            self.feed.log("error", f"Failed to print the hook statistics: {type(e).__name__}: {e}")

    def _on_progress(self, progress: dict) -> None:
        try:
            counts = [int(progress.get(key, 0)) for key in ("hooked", "resolving", "notFound", "waiting")]
        except (TypeError, ValueError):
            return
        was_busy = self._hook_status.busy
        self._hook_status.update(*counts)
        if was_busy and not self._hook_status.busy:
            self._hooks_ready_at = time.monotonic()
        # Without a TTY there is no status bar, so log once; integration tests wait for this line.
        if was_busy and not self._hook_status.busy and not self.feed.console.is_terminal:
            self.feed.log("info", self._hook_status.describe())

    def _on_agent_crash(self, crash: dict) -> None:
        # Escape untrusted data from the agent before it reaches the terminal summary.
        crash = escape_strings(crash)
        backtrace = crash.get("backtrace")
        hooks = crash.get("hooks")
        crash["backtrace"] = [frame for frame in backtrace if isinstance(frame, dict)] if isinstance(backtrace, list) else []
        crash["hooks"] = [str(hook) for hook in hooks] if isinstance(hooks, list) else []
        self._agent_crash = crash

    def _on_self_termination(self, termination: dict) -> None:
        # The app's call waits for this receipt.
        self.script.post({"type": "selfTerminationReceived"})
        termination = escape_strings(termination)
        lines = [f"The app tries to end itself: {termination.get('call')}"]
        for label, key in (("Java", "javaStackTrace"), ("Native", "nativeStackTrace")):
            frames = termination.get(key)
            if isinstance(frames, list) and frames:
                lines += [f"{label} stack trace:", *(f"  {frame}" for frame in frames)]
        if termination.get("skipped"):
            lines.append(f"Stack trace incomplete: {termination['skipped']}")
        self._log_verbose("info", "\n".join(lines))

    def _on_reload_error(self, path: Path, error: Exception) -> None:
        self.feed.log("warn", describe_reload_error(path, error))

    def _describe_stop_reason(self) -> str:
        # Escape untrusted text such as a crash summary containing app module names.
        return escape_controls(self._stop_reason_text())

    def _stop_reason_text(self) -> str:
        if self._crash is not None:
            return f"process crashed ({self._crash.summary})"
        # Only trust the agent crash report once the process actually terminated.
        if self._agent_crash is not None and self._stop_reason == "process-terminated":
            return f"process crashed ({self._agent_crash.get('type')} at {self._agent_crash.get('address')})"
        if self._stop_reason == "user interrupt":
            return "stopped by user (Ctrl+C)"
        if self._stop_reason and self._stop_reason.startswith("error: "):
            return "E" + self._stop_reason[1:]
        if self._stop_reason:
            return self._stop_reason[0].upper() + self._stop_reason[1:].replace("-", " ")
        return "stopped"

    def _exit_code_for_stop_reason(self) -> int:
        return 0 if self._stop_reason in (None, "user interrupt") else 1

    def _crash_details(self) -> list[Text]:
        if self._stop_reason != "process-terminated":
            return []
        lines = []
        crash = self._agent_crash
        if crash:
            backtrace = crash.get("backtrace") or []
            crashed_in = list(dict.fromkeys(str(frame["hook"]) for frame in backtrace if frame.get("hook")))
            hooks = crash.get("hooks") or []
            if crashed_in:
                lines.append(Text.assemble("  Crashed in hooked function: ", (", ".join(crashed_in), f"bold {LEVEL_STYLES['error']}")))
            elif hooks:
                lines.append(
                    Text.assemble(
                        "  No hooked function on the crashing stack, but hooks in its modules: ",
                        (", ".join(hooks), f"bold {LEVEL_STYLES['warn']}"),
                    )
                )
            if crashed_in or hooks:
                lines.append(Text("    A hook at a wrong offset or with wrong params can corrupt the app's code or data.", style="dim"))
            if backtrace:
                lines.append(Text("  Backtrace:"))
                lines.extend(_format_crash_frame(frame) for frame in backtrace)
        if self.platform == "android":
            # Shown even after a Java crash, which the agent does not see as a native exception.
            crashed = self._crash is not None or self._agent_crash is not None
            hint = "For the full crash report" if crashed else "If the app crashed, for the crash report"
            lines.append(Text(f"  {hint} run: adb logcat -d -b crash", style="dim"))
            if not crashed:
                # Android kills unresponsive apps (ANR), e.g. when hooks slow startup too much.
                lines.append(Text("  If the app stopped responding (ANR), run: adb logcat -d -b events | grep am_anr", style="dim"))
        return lines

    def _log_verbose(self, level: str, message: str) -> None:
        if self.options.agent_option_very_verbose or (level == "info" and self.options.agent_option_verbose):
            self.feed.log(level, message)

    def _report_detachment(self) -> None:
        if self._detachment is None or self._stop_reason == "user interrupt" or self.options.agent_log_level == "warn":
            return
        self._log_detachment(self._detachment)
        self._log_crash_reports(self._detachment)
        self._log_last_agent_activity(self._detachment)

    def _log_detachment(self, detachment: _Detachment) -> None:
        pid = self._pid if self._pid is not None else "unknown"
        parts = [f"Session detached: {escape_controls(str(detachment.reason))} (pid {pid})"]
        if self._attached_at is not None:
            start = "spawn" if self.spawned_pid is not None else "attach"
            parts.append(f"{_seconds_between(self._attached_at, detachment.at)} after {start}")
        if self._hooks_ready_at is None:
            parts.append("before the hooks were ready")
        else:
            parts.append(f"{_seconds_between(self._hooks_ready_at, detachment.at)} after hooks ready")
        self._log_verbose("info", ", ".join(parts))

    def _log_crash_reports(self, detachment: _Detachment) -> None:
        crash = detachment.crash
        if crash is not None:
            self._log_verbose("info", f"Crash reported by Frida: {escape_controls(str(crash.summary))}")
            self._log_verbose("debug", f"Frida crash object: pid {crash.pid}, process {escape_controls(str(crash.process_name))}")
            self._log_verbose("debug", f"Frida crash parameters: {escape_strings(crash.parameters)}")
            self._log_verbose("debug", f"Frida crash report:\n{crash.report}")
        if self._agent_crash is not None:
            self._log_verbose("info", f"Crash reported by the agent: {self._agent_crash.get('type')} at {self._agent_crash.get('address')}")
            self._log_verbose("debug", f"Agent crash report:\n{json.dumps(self._agent_crash, indent=2)}")
        if crash is None and self._agent_crash is None:
            self._log_verbose("info", "No crash reported by Frida or the agent")

    def _log_last_agent_activity(self, detachment: _Detachment) -> None:
        last = self._last_agent_message
        if last is None:
            self._log_verbose("debug", "No message received from the agent")
        else:
            clock = last.clock.strftime("%H:%M:%S.%f")[:-3]
            before = _seconds_between(last.at, detachment.at)
            self._log_verbose("debug", f"Last message from the agent: {escape_controls(last.type)} at {clock}, {before} before the session detached")
        for call in self._failed_rpc_calls:
            self._log_verbose("debug", f"RPC call failed because the session was gone: {escape_controls(call)}")

    def _print_summary(self) -> None:
        self.feed.print()
        reason = self._describe_stop_reason()
        crashed = reason.startswith("process crashed")
        self.feed.print(Text.assemble("  Stopped: ", (reason, f"bold {LEVEL_STYLES['error']}" if crashed else "")))
        for line in self._crash_details():
            self.feed.print(line)
        if self._output_opened:
            if hooks_summary := self._hook_status.summary():
                self.feed.print(f"  Hooks: {hooks_summary}")
            self.feed.print(f"  Events captured: {self.output.event_count:,}")
            self.feed.print(f"  Output written to: {self.options.output_path}")
        self.feed.print()

    def _update_status_line(self) -> None:
        # Leave untruncated; the status bar crops to terminal width on each redraw.
        self.feed.status(self.output.event_count, self.output.last_event)

    def _print_header(self) -> None:
        agent_frida_version_path = files("frooky") / "agent" / "dist" / "version.json"
        agent_frida_version_json = json.loads(agent_frida_version_path.read_text(encoding="utf-8"))
        agent_frida_version = str(agent_frida_version_json["frida"])

        logo = [
            "   ___    ____           ",
            "  / __\\  / _  |    _     _    _  _   _   _",
            " / _\\   | (_) |  / _ \\ / _ \\ | / /  | | | |",
            "/ /     / / | | | (_) | (_) ||  <   | |_| |",
            "\\/     /_/  |_|  \\___/ \\___/ |_|\\_\\  \\__, |",
            "                                     |___/",
            "",
            "  .------.      .-------.      .------.",
            "  | YAML |----->| FRIDA |----->| JSON |",
            "  '------'      '-------'      '------'",
        ]

        def fmt_version(v: Optional[str]) -> str:
            return v if v in (None, "unknown") else f"v{v}"

        def fmt_group(group: dict) -> list[str]:
            width = max(len(label) + 1 for label in group) + 1
            return [f"{(label + ':').ljust(width)}{value}" for label, value in group.items()]

        frida_versions = {
            "Frida host": fmt_version(frida.__version__),
            "Frida device": fmt_version(self.device_frida_version),
            "Frida agent": fmt_version(agent_frida_version),
        }
        session_info = {
            "Device": escape_controls(self.device.name + (f" ({self.device.id})" if self.device.id else "")),
            "Target": escape_controls(describe_target(self.device, self.options, spawned=self.spawned_pid is not None)),
            "Output": escape_controls(str(self.options.output_path)),
            "Runtime": {"qjs": "QuickJS", "v8": "V8"}[self.options.runtime or "qjs"],
            "Keys": "R reload  S stats  E events  ^C stop" if self._key_listener.active else "^C stop",
        }
        # Format as one group so values align, then separate Keys with a blank line.
        *session_lines, keys_line = fmt_group(session_info)

        info = [
            f"Frooky v{frooky_version}",
            "",
            *fmt_group(frida_versions),
            "",
            *session_lines,
            "",
            keys_line,
        ]

        logo_width = max(len(line) for line in logo)

        lines = [""]
        for i in range(max(len(logo), len(info))):
            logo_part = logo[i].ljust(logo_width) if i < len(logo) else " " * logo_width
            info_part = info[i] if i < len(info) else ""
            lines.append(f"{logo_part}   {info_part}")

        lines.append("")

        self.feed.print("\n".join(lines))
        self._update_status_line()

    def _print_swift_preview_notice(self, hook_configs: list[dict]) -> None:
        if self.platform == "ios" and any(_has_swift_hooks(config) for config in hook_configs):
            message = "  Swift support is a preview, as is frida-swift-bridge 4 it builds on: expect missing or wrong events.\n"
            self.feed.print(Text(message, style=f"bold {LEVEL_STYLES['warn']}"))

    def _update_frooky_config(self, path: Path, *args) -> None:
        try:
            self._call_agent("update_frooky_config", str(path), *args)
        except Exception as e:
            # Log instead of raising; if the session was lost, the detached handler reports why.
            self.feed.log("error", f"Failed to update the hooks of {path.name}: {e}")

    def _apply_hook_file_changes(self, watcher: HookFileWatcher) -> None:
        for path, hook_config in watcher.poll():
            self.feed.log("info", f"Change detected in {path.name}, updating hooks...")
            self._update_frooky_config(path, hook_config)

    def _reload_hook_files(self, watcher: Optional[HookFileWatcher]) -> None:
        self.feed.log("info", "Reloading hook files and retrying hooks that were not found...")
        if watcher:
            watcher.poll()
            reloaded = watcher.current()
        else:
            reloaded = []
            for path in dict.fromkeys(self.options.hook_paths):
                try:
                    reloaded.append((path, load_hook_config(path)))
                except Exception as e:
                    self._on_reload_error(path, e)
        for path, hook_config in reloaded:
            self._update_frooky_config(path, hook_config, True)

    def _detach(self) -> bool:
        def detach() -> None:
            if self.script:
                try:
                    # Unhook what script.unload() cannot remove safely; see FrookyAgent.prepareDetach().
                    self._call_agent("prepare_detach")
                except Exception:
                    pass
            for script in [self.script, *self.user_scripts]:
                if script:
                    try:
                        script.unload()
                    except Exception:
                        pass
            if self.session:
                try:
                    self.session.detach()
                except Exception:
                    pass

        # Daemon thread so a deadlocked agent cannot block exit.
        thread = threading.Thread(target=detach, name="frooky-detach", daemon=True)
        thread.start()
        try:
            thread.join(DETACH_TIMEOUT_SECONDS)
        except KeyboardInterrupt:
            pass
        return not thread.is_alive()

    def _kill_unresumed_spawn(self) -> None:
        if self.spawned_pid is None or self._spawned_resumed or self.device is None:
            return
        try:
            self.device.kill(self.spawned_pid)
            self.feed.log("info", f"Killed the spawned process {self.spawned_pid}, which was never resumed")
        except Exception as e:
            self.feed.log("warn", f"Failed to kill the suspended process {self.spawned_pid}: {e}")

    def run(self) -> int:
        with _default_sigint_handler():
            try:
                self.feed.start()
                watcher = HookFileWatcher(self.options.hook_paths, self._on_reload_error) if self.options.watch else None
                hook_configs = watcher.configs if watcher else load_hook_configs(self.options.hook_paths)

                self.output.truncate()
                self.output.open()
                self._output_opened = True

                self.device = get_device(self.options, choose=self._choose_device)
                self.session, self.spawned_pid = attach_or_spawn(self.device, self.options, lambda message: self.feed.log("info", message))
                self._attached_at = time.monotonic()
                self._pid = self.spawned_pid or session_pid(self.session) or self.options.attach_pid
                # Detect after attaching so iOS Simulator processes can be distinguished from macOS apps.
                self.platform = detect_platform(self.device, self._pid)
                self.session.on("detached", self._on_session_detached)
                self.device_frida_version = get_device_frida_version(self.session)

                script_path = files("frooky") / "agent" / "dist" / f"agent-{self.platform}.js"
                script_source = script_path.read_text(encoding="utf-8")

                self._key_listener.start()
                self._print_header()
                self._print_swift_preview_notice(hook_configs)
                self.feed.hook_status(self._hook_status)
                if self.options.spawn and self.spawned_pid is None:
                    self.feed.log(
                        "info",
                        f"Launched {self.options.spawn} in the iOS Simulator via simctl and attached (not suspended; first startup calls may be missed)",
                    )

                self.script = self.session.create_script(script_source, runtime=self.options.runtime)
                self.script.on(
                    "message",
                    create_message_handler(
                        self.output,
                        self.feed,
                        lambda: self._print_events,
                        on_progress=self._on_progress,
                        on_crash=self._on_agent_crash,
                        on_batch=self._update_status_line,
                        on_received=self._on_agent_message,
                        on_self_termination=self._on_self_termination,
                    ),
                )
                self.script.set_log_handler(create_log_handler(self.feed, on_received=self._on_agent_message))
                self.script.load()

                self.user_scripts = load_user_scripts(self.session, self.script, self.options.user_scripts, self.feed, self.platform, self.options.runtime)

                self._call_agent("init_frooky_agent", self.options.agent_log_level, self.options.keep_empty_fields, self.options.agent_log_level != "warn", self.options.frida_types)

                # Use file paths as config IDs so the agent can replace them on reload.
                config_ids = [str(path) for path in self.options.hook_paths]
                self._call_agent("load_frooky_configs", hook_configs, config_ids)

                # Apps launched in the iOS Simulator are already running (spawned_pid is None).
                if self.spawned_pid is not None:
                    self.device.resume(self.spawned_pid)
                    self._spawned_resumed = True

                # Re-check _stop_event after sleep before making RPC calls to a detached agent.
                while not self._stop_event.is_set():
                    time.sleep(0.5)
                    if self._stop_event.is_set():
                        break
                    if self._statistics_requested.is_set():
                        self._statistics_requested.clear()
                        self._print_hook_statistics()
                    if self._reload_requested.is_set():
                        self._reload_requested.clear()
                        self._reload_hook_files(watcher)
                    elif watcher:
                        self._apply_hook_file_changes(watcher)

            except KeyboardInterrupt:
                print("\b\b  ", end="", flush=True)
                self._stop_reason = "user interrupt"

            except Exception as e:
                self.feed.log("error", f"Error: {e}")
                # Prefer a session-detached reason (e.g. crash during load) over the resulting RPC error.
                if not self._stop_event.is_set():
                    self._stop_reason = f"error: {e}"

            finally:
                self._key_listener.stop()
                if not self._detach():
                    self.feed.log(
                        "warn",
                        f"The agent didn't respond within {DETACH_TIMEOUT_SECONDS:g} s, e.g. because the app hangs inside a hook. Stopped without detaching; restart the app if it stays frozen.",
                    )
                self._kill_unresumed_spawn()
                self.output.close()
                self._report_detachment()
                self._stop_live_terminal()
                self._print_summary()

        return self._exit_code_for_stop_reason()


def _has_swift_hooks(hook_config: dict) -> bool:
    return any(key.startswith("swift") for collection in hook_config["hookCollections"] for key in collection)


def _seconds_between(start: float, end: float) -> str:
    return f"{max(end - start, 0):.1f} s"


def _format_crash_frame(frame: dict) -> Text:
    address, _, location = str(frame.get("frame", "")).partition(" ")
    module, _, symbol = location.partition("!")
    hook = frame.get("hook")
    if hook:
        style = f"bold {LEVEL_STYLES['error']}"
        return Text.assemble("  → ", (f"{address} {location}", style), (f"  ← hook {hook}", style))
    return Text.assemble("    ", (address, "dim"), " ", (module, LEVEL_STYLES["info"]), ("!", "dim"), symbol)
