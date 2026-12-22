from __future__ import annotations

import signal
import threading
import time
from contextlib import contextmanager, suppress
from importlib.resources import files
from pathlib import Path
from typing import Optional

import frida
from rich.text import Text

from ..palette import LEVEL_STYLES
from ..sanitize import escape_controls, escape_strings
from .banner import format_banner
from .config import load_hook_config, load_hook_configs, load_user_scripts
from .device import (
    attach_or_spawn,
    choose_device,
    describe_target,
    detect_platform,
    get_device,
    get_device_frida_version,
    runs_in_simulator,
    session_pid,
)
from .feed import Feed, HookStatus
from .keys import KeyListener
from .messages import create_log_handler, create_message_handler
from .options import RunnerOptions
from .output import OutputWriter
from .session_end import USER_INTERRUPT, SessionEnd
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
        self._end = SessionEnd()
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
        if self._end.record_detachment(reason, crash):
            self._stop_event.set()

    def _call_agent(self, name: str, *args):
        try:
            if self.script is None:
                raise RuntimeError("the agent isn't loaded")
            return getattr(self.script.exports_sync, name)(*args)
        except Exception as e:
            # An RPCException comes from the agent itself, so the session still exists.
            if not isinstance(e, frida.RPCException):
                self._end.failed_rpc_calls.append(f"{name}(): {e}")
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
            self._end.hooks_ready_at = time.monotonic()
        # Without a TTY there is no status bar, so log once; integration tests wait for this line.
        if was_busy and not self._hook_status.busy and not self.feed.console.is_terminal:
            self.feed.log("info", self._hook_status.describe())

    def _on_self_termination(self, termination: dict) -> None:
        # The app's call waits for this receipt.
        if self.script:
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

    def _log_verbose(self, level: str, message: str) -> None:
        if self.options.agent_option_very_verbose or (level == "info" and self.options.agent_option_verbose):
            self.feed.log(level, message)

    def _report_detachment(self) -> None:
        if self.options.agent_log_level == "warn":
            return
        for level, message in self._end.detachment_log():
            self._log_verbose(level, message)

    def _print_summary(self) -> None:
        self.feed.print()
        reason = self._end.describe()
        crashed = reason.startswith("process crashed")
        self.feed.print(Text.assemble("  Stopped: ", (reason, f"bold {LEVEL_STYLES['error']}" if crashed else "")))
        for line in self._end.crash_details(self.platform):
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

    def _print_header(self, device: frida.Device) -> None:
        session_info = {
            "Device": escape_controls(device.name + (f" ({device.id})" if device.id else "")),
            "Target": escape_controls(describe_target(device, self.options, spawned=self.spawned_pid is not None)),
            "Output": escape_controls(str(self.options.output_path)),
            "Runtime": {"qjs": "QuickJS", "v8": "V8"}[self.options.runtime or "qjs"],
        }
        keys = "R reload  S stats  E events  ^C stop" if self._key_listener.active else "^C stop"
        self.feed.print(format_banner(self.device_frida_version, session_info, keys))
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
                # Unhook what script.unload() cannot remove safely; see FrookyAgent.prepareDetach().
                with suppress(Exception):
                    self._call_agent("prepare_detach")
            for script in [self.script, *self.user_scripts]:
                if script:
                    with suppress(Exception):
                        script.unload()
            if self.session:
                with suppress(Exception):
                    self.session.detach()

        # Daemon thread so a deadlocked agent cannot block exit.
        thread = threading.Thread(target=detach, name="frooky-detach", daemon=True)
        thread.start()
        # Another Ctrl+C ends a join early. Stopping then would skip the agent's safe unhooking.
        deadline = time.monotonic() + DETACH_TIMEOUT_SECONDS
        while thread.is_alive() and (remaining := deadline - time.monotonic()) > 0:
            with suppress(KeyboardInterrupt):
                thread.join(remaining)
        return not thread.is_alive()

    def _kill_unresumed_spawn(self) -> None:
        if self.spawned_pid is None or self._spawned_resumed or self.device is None:
            return
        try:
            self.device.kill(self.spawned_pid)
            self.feed.log("info", f"Killed the spawned process {self.spawned_pid}, which was never resumed")
        except Exception as e:
            self.feed.log("warn", f"Failed to kill the suspended process {self.spawned_pid}: {e}")

    def _connect(self) -> tuple[frida.Device, frida.Session, str]:
        device = self.device = get_device(self.options, choose=self._choose_device)
        session, self.spawned_pid = attach_or_spawn(device, self.options, lambda message: self.feed.log("info", message))
        self.session = session
        self._end.attached_at = time.monotonic()
        self._end.spawned = self.spawned_pid is not None
        self._end.pid = self.spawned_pid or session_pid(session) or self.options.attach_pid
        # Detect after attaching so iOS Simulator processes can be distinguished from macOS apps.
        platform = self.platform = detect_platform(device, self._end.pid)
        session.on("detached", self._on_session_detached)
        # The machine code that Frida's V8 generates ends an app in the Simulator, e.g. that of a regular expression.
        if platform == "ios" and self.options.runtime == "v8" and runs_in_simulator(session):
            raise RuntimeError("V8 doesn't work in the iOS Simulator, it would end the app. Run frooky without --runtime v8 to use QuickJS")
        self.device_frida_version = get_device_frida_version(session)
        return device, session, platform

    def _load_agent(self, session: frida.Session, platform: str) -> None:
        script_path = files("frooky") / "agent" / "dist" / f"agent-{platform}.js"
        script = self.script = session.create_script(script_path.read_text(encoding="utf-8"), runtime=self.options.runtime)
        script.on(
            "message",
            create_message_handler(
                self.output,
                self.feed,
                lambda: self._print_events,
                on_progress=self._on_progress,
                on_crash=self._end.record_agent_crash,
                on_batch=self._update_status_line,
                on_received=self._end.record_agent_message,
                on_self_termination=self._on_self_termination,
            ),
        )
        script.set_log_handler(create_log_handler(self.feed, on_received=self._end.record_agent_message))
        script.load()

        self.user_scripts = load_user_scripts(session, script, self.options.user_scripts, self.feed, platform, self.options.runtime)

        log_level = self.options.agent_log_level
        self._call_agent("init_frooky_agent", log_level, self.options.keep_empty_fields, log_level != "warn", self.options.frida_types)

    def _start_session(self, hook_configs: list[dict]) -> None:
        device, session, platform = self._connect()
        self._key_listener.start()
        self._print_header(device)
        self._print_swift_preview_notice(hook_configs)
        self.feed.hook_status(self._hook_status)
        if self.options.spawn and self.spawned_pid is None:
            self.feed.log(
                "info",
                f"Launched {self.options.spawn} in the iOS Simulator via simctl and attached (not suspended; first startup calls may be missed)",
            )
        self._load_agent(session, platform)

        # Use file paths as config IDs so the agent can replace them on reload.
        config_ids = [str(path) for path in self.options.hook_paths]
        self._call_agent("load_frooky_configs", hook_configs, config_ids)

        # Apps launched in the iOS Simulator are already running (spawned_pid is None).
        if self.spawned_pid is not None:
            device.resume(self.spawned_pid)
            self._spawned_resumed = True

    def _handle_requests(self, watcher: Optional[HookFileWatcher]) -> None:
        while not self._stop_event.is_set():
            time.sleep(0.5)
            # The session may be gone after the sleep, and the RPC calls below need the agent.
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

    def _finish(self) -> None:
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

    def run(self) -> int:
        with _default_sigint_handler():
            try:
                self.feed.start()
                watcher = HookFileWatcher(self.options.hook_paths, self._on_reload_error) if self.options.watch else None
                hook_configs = watcher.configs if watcher else load_hook_configs(self.options.hook_paths)

                self.output.truncate()
                self.output.open()
                self._output_opened = True

                self._start_session(hook_configs)
                self._handle_requests(watcher)

            except KeyboardInterrupt:
                print("\b\b  ", end="", flush=True)
                self._end.stop_reason = USER_INTERRUPT

            except Exception as e:
                self.feed.log("error", f"Error: {e}")
                # Prefer a session-detached reason (e.g. crash during load) over the resulting RPC error.
                if not self._stop_event.is_set():
                    self._end.stop_reason = f"error: {e}"

            finally:
                self._finish()

        return self._end.exit_code


def _has_swift_hooks(hook_config: dict) -> bool:
    return any(key.startswith("swift") for collection in hook_config["hookCollections"] for key in collection)
